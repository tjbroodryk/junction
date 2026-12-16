import { Inject, Injectable } from '@nestjs/common';
import type { ApprovalOverride, ProcessDefinition, RunApprovals } from '@junction/shared/v1';
import { and, asc, desc, eq, inArray, isNotNull, isNull, lt, lte, or, sql, type SQL } from 'drizzle-orm';
import { Coalescer } from '../../../database/coalescer.js';
import { GroupCommit } from '../../../database/group-commit.js';
import { Prepared } from '../../../database/prepared.js';
import { UNIT_OF_WORK, type UnitOfWork } from '../../../database/unit-of-work.js';
import { canonicalHash, CLOCK, FrameId, InterruptId, type Clock } from '../../../kernel/index.js';
import { Together } from '../../application/together.js';
import type { HarnessStore, HoldPatch, PayloadEquals, ResolveInput, RunGroup, RunPatch } from '../../application/ports.js';
import { FrameKeys, isTerminalFrame, type FinishFrame, type Frame, type FrameFence, type OpenFrame, type PlannedFrame } from '../../domain/frame.js';
import type { Interrupt, InterruptHold, NewInterrupt, OfferedCall, SettledHold } from '../../domain/interrupt.js';
import type { ResourceClaim } from '../../domain/resources.js';
import type { NewRun, Run, RunFilter, RunStatus } from '../../domain/run.js';
import { pausedRun } from './run-pause.sql.js';
import { byIds, textArray } from './run-scoped.js';
import {
  frame,
  frameEvent,
  interrupt,
  run,
  runDefinition,
  runGroup,
  runIdempotency,
  sweepLease,
  type FrameRow,
  type InterruptRow,
  type RunGroupRow,
  type RunRow,
} from './schema.js';

const ACTIVE: RunStatus[] = ['queued', 'running', 'waiting'];

/** Tries at a resolve that keeps losing deadlocks before its error goes up. */
const CLOSE_ATTEMPTS = 3;
/** The same for a batch of several callers' resolves, before it is split into each one's. */
const BATCH_CLOSE_ATTEMPTS = 2;

/**
 * Resolve batches: how many statements of resolutions made outside a
 * transaction a pod has out at once, each taking whatever arrived while the others were out. A
 * load test with 4 of a pod's 20 connections had results queue behind them,
 * doubling a worker's wait for its resolve; `JUNCTION_RESOLVE_BATCHES` sets it.
 * `maxBatch` is kept small because a batch holds its interrupt and run rows
 * for the whole statement, and a lease or release on one of those runs waits
 * that long; `maxWaitMs` is how long a short batch waits for company, and
 * only while `waitFrom` batches are out: waiting whenever one was out added
 * ~45 ms to a lone run on an idle stack, its fan-out's writes each waiting
 * on the others. Run releases are batched with the same settings.
 */
export interface ResolveBatches {
  concurrency: number;
  maxBatch: number;
  maxWaitMs: number;
  waitFrom: number;
}

export const DEFAULT_RESOLVE_BATCHES: ResolveBatches = { concurrency: 12, maxBatch: 20, maxWaitMs: 5, waitFrom: 6 };

export const RESOLVE_BATCHES = Symbol('ResolveBatches');

/** A run lease let go with no more than an advance lets go with, so it can go in a batch. */
interface Release {
  runId: string;
  podId: string;
  patch: Pick<RunPatch, 'status' | 'nextWakeAt'>;
}

/** What each resolved interrupt is set to, picked out per row by its id. */
interface ResolutionColumns {
  status: SQL;
  resolution: SQL;
  resolvedBy: SQL;
  handout: SQL;
}

/** `deadlock_detected`. Drizzle wraps the driver's error, so the SQLSTATE may be on a cause. */
function isDeadlock(error: unknown): boolean {
  for (let current = error; current; current = (current as { cause?: unknown }).cause) {
    if ((current as { code?: unknown }).code === '40P01') return true;
  }
  return false;
}

// The reads every step makes, built once. See `Prepared`.
const Q = {
  run: new Prepared((db) => db.select().from(run).where(eq(run.id, sql.placeholder('id'))).limit(1)),
  frames: new Prepared((db) => db.select().from(frame).where(eq(frame.runId, sql.placeholder('runId'))).orderBy(asc(frame.seq))),
  frame: new Prepared((db) => db.select().from(frame).where(eq(frame.id, sql.placeholder('id'))).limit(1)),
  // By id and the run it carries: on a table partitioned by run, one partition.
  frameOfRun: new Prepared((db) =>
    db
      .select()
      .from(frame)
      .where(and(eq(frame.runId, sql.placeholder('runId')), eq(frame.id, sql.placeholder('id'))))
      .limit(1),
  ),
  acquireRunLease: new Prepared((db) =>
    db
      .update(run)
      .set({
        leasedBy: sql`${sql.placeholder('podId')}`,
        leaseUntil: sql`${sql.placeholder('leaseUntil')}::timestamptz`,
        wakeRequested: false,
        // Taken up by this advance. Anything that needs another stamps it
        // again meanwhile, and `releaseRunLease` keeps that stamp.
        nextWakeAt: null,
        status: sql`CASE WHEN ${run.status} IN ('queued','waiting') THEN 'running' ELSE ${run.status} END`,
        startedAt: sql`COALESCE(${run.startedAt}, now())`,
        updatedAt: sql`now()`,
      })
      .where(
        and(
          eq(run.id, sql.placeholder('runId')),
          inArray(run.status, ACTIVE),
          or(
            isNull(run.leaseUntil),
            lt(run.leaseUntil, sql`${sql.placeholder('now')}::timestamptz`),
            eq(run.leasedBy, sql.placeholder('podId')),
          ),
        ),
      )
      .returning(),
  ),
  interrupt: new Prepared((db) => db.select().from(interrupt).where(eq(interrupt.id, sql.placeholder('id'))).limit(1)),
  interruptOfRun: new Prepared((db) =>
    db
      .select()
      .from(interrupt)
      .where(and(eq(interrupt.runId, sql.placeholder('runId')), eq(interrupt.id, sql.placeholder('id'))))
      .limit(1),
  ),
  interruptByKey: new Prepared((db) =>
    db
      .select()
      .from(interrupt)
      .where(and(eq(interrupt.runId, sql.placeholder('runId')), eq(interrupt.key, sql.placeholder('key'))))
      .limit(1),
  ),
};

/**
 * The checkpoint store on Postgres.
 *
 * Every method is one statement or one short transaction, and the guarantees
 * the harness relies on are Postgres' own: the unique index on `(run_id, key)`
 * is what makes `openFrame` idempotent, the conditional `UPDATE … WHERE
 * lease_until < now()` is what makes `acquireRunLease` a lock, and `ON CONFLICT DO
 * NOTHING … RETURNING` is what makes two pods opening the same interrupt
 * produce one row. None of it needs a connection held across a model call.
 */
@Injectable()
export class PostgresHarnessStore implements HarnessStore {
  // Writes that steps going together make in the same turn, sent as one statement per run.
  private readonly frameOpens = new Coalescer((inputs: OpenFrame[]) => this.openFrames(inputs));
  private readonly frameFinishes = new Coalescer((finishes: { frameId: string; patch: FinishFrame; fence?: FrameFence }[]) => this.finishFrames(finishes));
  private readonly offerings = new Coalescer((batches: NewInterrupt[][]) => this.offerTogether(batches));
  private readonly resolveBatches: GroupCommit<ResolveInput, { interrupts: Interrupt[]; wake: string[] }>;
  private readonly releaseBatches: GroupCommit<Release, { due: boolean }>;
  // Definitions never change and groups are never deleted, so what this pod
  // has seen stays true; each kept to a bound.
  private readonly definitions = new Map<string, ProcessDefinition>();
  private readonly groups = new Map<string, true>();

  constructor(
    @Inject(UNIT_OF_WORK) private readonly uow: UnitOfWork,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(RESOLVE_BATCHES) batches: ResolveBatches,
  ) {
    // Keyed by run: a resolve locks its interrupts' runs' rows, and a
    // fan-out's answers are on one run.
    this.resolveBatches = new GroupCommit((inputs: ResolveInput[]) => this.resolveBatch(inputs), {
      ...batches,
      kind: 'resolve',
      keysOf: (input) => input.resolutions.map((entry) => InterruptId.runOf(entry.id) ?? entry.id),
    });
    this.releaseBatches = new GroupCommit((releases: Release[]) => this.releaseBatch(releases), { ...batches, kind: 'release' });
  }

  private get db() {
    return this.uow.queryable;
  }

  // ── runs ────────────────────────────────────────────────────────────────

  async createRun(input: NewRun): Promise<{ run: Run; created: boolean }> {
    const [result] = await this.createRuns([input]);
    return result!;
  }

  async createRuns(inputs: readonly NewRun[]): Promise<{ run: Run; created: boolean }[]> {
    if (inputs.length === 0) return [];
    // Once a definition, not once a run: a batch is many runs of one.
    const hashes = new Map<ProcessDefinition, string>();
    for (const input of inputs) {
      if (!hashes.has(input.definition)) hashes.set(input.definition, await this.storeDefinition(input.definition));
    }
    // A key is taken in `run_idempotency` before its run is written, in one
    // transaction, so a key never names a run that isn't there. Runs without
    // a key skip the transaction.
    const keyed = inputs.some((input) => input.idempotencyKey);
    const rows = keyed ? await this.uow.run(() => this.insertKeyedRuns(inputs, hashes)) : await this.insertRuns(inputs, hashes);
    const inserted = new Map(rows.map((row) => [row.id, row]));

    const groups = new Map<string, { tenantId: string; groupKey: string }>();
    for (const input of inputs) {
      if (input.groupKey && inserted.has(input.id)) groups.set(`${input.tenantId}\u0000${input.groupKey}`, { tenantId: input.tenantId, groupKey: input.groupKey });
    }
    for (const group of groups.values()) await this.openGroup(group.tenantId, group.groupKey);

    // Not inserted: the id was already taken (a child started again), or the key was.
    const missing = inputs.filter((input) => !inserted.has(input.id));
    const existing = missing.length === 0 ? [] : await this.existingRuns(missing);
    return inputs.map((input) => {
      const row = inserted.get(input.id);
      if (row) return { run: toRun(row, input.definition), created: true };
      const found =
        existing.find((other) => other.id === input.id) ??
        (input.idempotencyKey ? existing.find((other) => other.tenantId === input.tenantId && other.idempotencyKey === input.idempotencyKey) : undefined);
      if (!found) throw new Error(`run ${input.id} was not inserted and cannot be found`);
      return { run: found, created: false };
    });
  }

  /** Takes the keys not yet taken, then writes the runs that took one and those without. */
  private async insertKeyedRuns(inputs: readonly NewRun[], hashes: Map<ProcessDefinition, string>): Promise<RunRow[]> {
    const wanted = inputs.filter((input) => input.idempotencyKey);
    const taken = await this.db
      .insert(runIdempotency)
      .values(wanted.map((input) => ({ tenantId: input.tenantId, key: input.idempotencyKey!, runId: input.id })))
      .onConflictDoNothing()
      .returning({ runId: runIdempotency.runId });
    const won = new Set(taken.map((row) => row.runId));
    const writing = inputs.filter((input) => !input.idempotencyKey || won.has(input.id));
    return writing.length === 0 ? [] : this.insertRuns(writing, hashes);
  }

  private async insertRuns(inputs: readonly NewRun[], hashes: Map<ProcessDefinition, string>): Promise<RunRow[]> {
    return this.db
      .insert(run)
      .values(
        inputs.map((input) => ({
          id: input.id,
          tenantId: input.tenantId,
          processKind: input.processKind,
          processName: input.processName,
          status: 'queued',
          groupKey: input.groupKey ?? null,
          idempotencyKey: input.idempotencyKey ?? null,
          idempotencyHash: input.idempotencyHash ?? null,
          parentRunId: input.parentRunId ?? null,
          parentInterruptId: input.parentInterruptId ?? null,
          rootRunId: input.rootRunId ?? input.id,
          depth: input.depth ?? 0,
          trigger: input.trigger ?? 'api',
          priority: input.priority ?? 0,
          definitionHash: hashes.get(input.definition)!,
          input: input.input ?? null,
          conversationId: input.conversationId ?? null,
          metadata: input.metadata ?? {},
          toolQueue: input.toolQueue ?? null,
          inboxSeq: input.inboxSeq ?? 0,
          // A child's are its root's as it is written: read in the insert,
          // so one started while an override is being set cannot miss it.
          approvals:
            input.rootRunId && input.rootRunId !== input.id ? sql`(SELECT r.approvals FROM run r WHERE r.id = ${input.rootRunId})` : (input.approvals ?? null),
          // Due at once: a queued run whose first wake is lost is the sweeper's.
          nextWakeAt: sql`now()`,
        })),
      )
      .onConflictDoNothing()
      .returning();
  }

  /** The runs already holding these ids, or these tenants' idempotency keys, in one read. */
  private async existingRuns(inputs: readonly NewRun[]): Promise<Run[]> {
    const keyed = inputs.flatMap((input) => (input.idempotencyKey ? [sql`(${input.tenantId}, ${input.idempotencyKey})`] : []));
    const rows = await this.db
      .select()
      .from(run)
      .where(
        or(
          inArray(
            run.id,
            inputs.map((input) => input.id),
          ),
          keyed.length > 0
            ? sql`${run.id} IN (SELECT k.run_id FROM run_idempotency k WHERE (k.tenant_id, k.key) IN (${sql.join(keyed, sql`, `)}))`
            : undefined,
        ),
      );
    return this.toRuns(rows);
  }

  async findRunByIdempotencyKey(tenantId: string, key: string): Promise<Run | null> {
    const [held] = await this.db
      .select({ runId: runIdempotency.runId })
      .from(runIdempotency)
      .where(and(eq(runIdempotency.tenantId, tenantId), eq(runIdempotency.key, key)))
      .limit(1);
    return held ? this.getRun(held.runId) : null;
  }

  async getRun(runId: string): Promise<Run | null> {
    const [row] = await Q.run.execute(this.db, { id: runId });
    return row ? this.toRun(row) : null;
  }

  // ── definitions ─────────────────────────────────────────────────────────

  /**
   * Writes the definition unless this pod already has, and gives its hash.
   * Inside a transaction it is always written and not remembered: a rollback
   * would take the row with it.
   */
  private async storeDefinition(definition: ProcessDefinition): Promise<string> {
    // Keys sorted, so the same definition built in another order hashes the same.
    const hash = canonicalHash(definition);
    if (this.definitions.has(hash)) return hash;
    await this.db
      .insert(runDefinition)
      .values({ hash, definition: definition as unknown as Record<string, unknown> })
      .onConflictDoNothing();
    if (!this.uow.inTransaction) remember(this.definitions, hash, definition);
    return hash;
  }

  /** The definitions behind these hashes: from memory, the rest in one read. */
  private async resolveDefinitions(hashes: Iterable<string>): Promise<Map<string, ProcessDefinition>> {
    const found = new Map<string, ProcessDefinition>();
    const missing: string[] = [];
    for (const hash of new Set(hashes)) {
      const known = this.definitions.get(hash);
      if (known) found.set(hash, known);
      else missing.push(hash);
    }
    if (missing.length === 0) return found;
    const rows = await this.db
      .select({ hash: runDefinition.hash, definition: runDefinition.definition })
      .from(runDefinition)
      .where(inArray(runDefinition.hash, missing));
    for (const row of rows) {
      const definition = row.definition as unknown as ProcessDefinition;
      found.set(row.hash, definition);
      if (!this.uow.inTransaction) remember(this.definitions, row.hash, definition);
    }
    return found;
  }

  private async toRun(row: RunRow): Promise<Run> {
    return (await this.toRuns([row]))[0]!;
  }

  private async toRuns(rows: RunRow[]): Promise<Run[]> {
    const definitions = await this.resolveDefinitions(rows.map((row) => row.definitionHash));
    return rows.map((row) => {
      const definition = definitions.get(row.definitionHash);
      if (!definition) throw new Error(`run ${row.id}: definition ${row.definitionHash} is missing`);
      return toRun(row, definition);
    });
  }

  /** The run, its frames whole and its interrupts, as `loadRunForPlanning` reads them: one round trip, one snapshot. */
  async loadRunState(runId: string) {
    const result = await this.db.execute<{ run: Record<string, unknown> | null; frames: Record<string, unknown>[]; interrupts: Record<string, unknown>[] }>(sql`
      SELECT
        (SELECT to_jsonb(r) FROM run r WHERE r.id = ${runId}) AS run,
        COALESCE((SELECT jsonb_agg(to_jsonb(f) ORDER BY f.seq) FROM frame f WHERE f.run_id = ${runId}), '[]'::jsonb) AS frames,
        COALESCE((SELECT jsonb_agg(to_jsonb(i) ORDER BY i.created_at) FROM interrupt i WHERE i.run_id = ${runId}), '[]'::jsonb) AS interrupts
    `);
    const loaded = result.rows[0];
    if (!loaded?.run) return null;
    return {
      run: await this.toRun(fromJsonRow<RunRow>(loaded.run, RUN_DATES)),
      frames: loaded.frames.map((raw) => toFrame(fromJsonRow<FrameRow>(raw, FRAME_DATES))),
      interrupts: loaded.interrupts.map(interruptFromJson),
    };
  }

  async acquireRunLease(runId: string, podId: string, leaseUntil: Date): Promise<Run | null> {
    const rows = await Q.acquireRunLease.execute(this.db, { runId, podId, leaseUntil, now: this.clock.now() });
    return rows[0] ? this.toRun(rows[0]) : null;
  }

  async renewRunLease(runId: string, podId: string, leaseUntil: Date): Promise<boolean> {
    const rows = await this.db
      .update(run)
      .set({ leaseUntil })
      .where(and(eq(run.id, runId), eq(run.leasedBy, podId)))
      .returning({ id: run.id });
    return rows.length > 0;
  }

  async releaseRunLease(runId: string, podId: string, patch: RunPatch): Promise<{ due: boolean }> {
    // What an advance lets go with goes with the other advances' releases on
    // this pod; anything else, or inside a transaction, goes alone.
    if (!this.uow.inTransaction && Object.keys(patch).every((key) => key === 'status' || key === 'nextWakeAt')) {
      return this.releaseBatches.add({ runId, podId, patch });
    }
    return this.releaseOne(runId, podId, patch);
  }

  /**
   * Several advances' releases in one statement, each row's SET worked out
   * as `releaseOne` works it out. The run rows are locked in id order, so
   * two batches, or a batch and a resolve, queue rather than deadlock; one
   * that deadlocks anyway fails whole, and the group commit sends each alone.
   */
  private async releaseBatch(releases: readonly Release[]): Promise<{ due: boolean }[]> {
    if (releases.length === 1) return [await this.releaseOne(releases[0]!.runId, releases[0]!.podId, releases[0]!.patch)];
    const given = JSON.stringify(
      releases.map(({ runId, podId, patch }) => ({ id: runId, pod: podId, status: patch.status ?? null, next_wake_at: patch.nextWakeAt?.toISOString() ?? null })),
    );
    const ids = textArray(releases.map((release) => release.runId));
    // `IS NOT DISTINCT FROM`, not `=`, on the lease, so the rows are always
    // found by key. With `=`, statistics taken while next to nothing was
    // leased plan it through `run_leased_by`: cheap, a pod's few dozen
    // leases a row, but not one lookup.
    const result = await this.db.execute<{ id: string; due: boolean }>(sql`
      WITH x AS (
        SELECT * FROM jsonb_to_recordset(${given}::jsonb) AS x(id text, pod text, status text, next_wake_at timestamptz)
      ), locked AS (
        SELECT run.id FROM run
        WHERE run.id = ANY(${ids}::text[])
        ORDER BY run.id
        FOR UPDATE
      )
      UPDATE run
      SET status = COALESCE(x.status, run.status),
          next_wake_at = CASE WHEN run.wake_requested THEN now() ELSE LEAST(run.next_wake_at, x.next_wake_at) END,
          leased_by = NULL, lease_until = NULL, wake_requested = false, updated_at = now()
      FROM locked JOIN x ON x.id = locked.id
      WHERE run.id = locked.id AND run.leased_by IS NOT DISTINCT FROM x.pod
      RETURNING run.id, run.status IN ('queued','running','waiting') AND run.next_wake_at <= now() AS due
    `);
    const due = new Map(result.rows.map((row) => [row.id, row.due === true]));
    return releases.map((release) => ({ due: due.get(release.runId) ?? false }));
  }

  private async releaseOne(runId: string, podId: string, patch: RunPatch): Promise<{ due: boolean }> {
    // `acquireRunLease` cleared `next_wake_at`, so a value there now was stamped
    // during this advance (a resolution landing, a cancel) and is not lost to the
    // time the advance parked with: the earlier of the two stands. LEAST
    // ignores NULLs. A wake asked for meanwhile makes it due now. The SET is
    // worked out on the row as it is once this has it, so a request that
    // committed while this waited for the row is seen; one after finds the
    // run let go, and its asker wakes it (`requestWake`).
    const parked = patch.nextWakeAt ? sql`${patch.nextWakeAt.toISOString()}::timestamptz` : sql`NULL`;
    const rows = await this.db
      .update(run)
      .set({
        ...runPatch(patch),
        nextWakeAt: sql`CASE WHEN ${run.wakeRequested} THEN now() ELSE LEAST(${run.nextWakeAt}, ${parked}) END`,
        leasedBy: null,
        leaseUntil: null,
        wakeRequested: false,
        updatedAt: sql`now()`,
      })
      .where(and(eq(run.id, runId), eq(run.leasedBy, podId)))
      // Let go of due, something having landed or asked meanwhile: nothing
      // else will wake it, since both leave that to whoever held the run.
      .returning({ due: sql<boolean>`${run.status} IN ('queued','running','waiting') AND ${run.nextWakeAt} <= now()` });
    return { due: rows[0]?.due === true };
  }

  async requestWake(runId: string): Promise<{ held: boolean }> {
    const rows = await this.db
      .update(run)
      .set({ wakeRequested: true })
      .where(eq(run.id, runId))
      .returning({ held: sql<boolean>`${run.leasedBy} IS NOT NULL AND ${run.leaseUntil} > now()` });
    // A run that is gone is nobody's to wake.
    return { held: rows[0]?.held !== false };
  }

  async updateRun(runId: string, patch: RunPatch): Promise<Run | null> {
    const rows = await this.db
      .update(run)
      .set({ ...runPatch(patch), updatedAt: sql`now()` })
      .where(eq(run.id, runId))
      .returning();
    return rows[0] ? this.toRun(rows[0]) : null;
  }

  async setTreeApprovals(rootRunId: string, scope: 'run' | 'conversation', override: ApprovalOverride | null): Promise<{ approvals: RunApprovals | null; runIds: string[] }> {
    // Down `run_parent`, not by `root_run_id`: an index on that would be
    // one more write on every run inserted, for a statement only a click runs.
    const result = await this.db.execute<{ id: string; approvals: RunApprovals | null }>(sql`
      WITH RECURSIVE tree AS (
        SELECT id FROM run WHERE id = ${rootRunId}
        UNION ALL
        SELECT r.id FROM run r JOIN tree t ON r.parent_run_id = t.id
      )
      UPDATE run SET approvals = NULLIF(
        CASE WHEN ${override === null ? null : JSON.stringify(override)}::jsonb IS NULL
          THEN COALESCE(approvals, '{}'::jsonb) - ${scope}::text
          ELSE COALESCE(approvals, '{}'::jsonb) || jsonb_build_object(${scope}::text, ${override === null ? null : JSON.stringify(override)}::jsonb)
        END, '{}'::jsonb)
      WHERE id IN (SELECT id FROM tree) AND (id = ${rootRunId} OR status NOT IN ('completed', 'failed', 'cancelled'))
      RETURNING id, approvals
    `);
    const root = result.rows.find((row) => row.id === rootRunId);
    return { approvals: root?.approvals ?? null, runIds: result.rows.map((row) => row.id) };
  }

  async listChildRuns(runId: string): Promise<Run[]> {
    const rows = await this.db.select().from(run).where(eq(run.parentRunId, runId)).orderBy(asc(run.createdAt));
    return this.toRuns(rows);
  }

  async listRunsByKey(tenantId: string, groupKey: string): Promise<Run[]> {
    const rows = await this.db
      .select()
      .from(run)
      .where(and(eq(run.tenantId, tenantId), eq(run.groupKey, groupKey)))
      .orderBy(asc(run.createdAt));
    return this.toRuns(rows);
  }

  async noteSent(runId: string, sent: { inboxSeq?: number; queuedSeq?: number; followUpRunId?: string }): Promise<Run | null> {
    const rows = await this.db
      .update(run)
      .set({
        ...(sent.inboxSeq !== undefined ? { inboxSeq: sql`GREATEST(${run.inboxSeq}, ${sent.inboxSeq})` } : {}),
        ...(sent.queuedSeq !== undefined ? { queuedSeq: sql`GREATEST(${run.queuedSeq}, ${sent.queuedSeq})` } : {}),
        ...(sent.followUpRunId !== undefined ? { followUpRunId: sql`COALESCE(${run.followUpRunId}, ${sent.followUpRunId})` } : {}),
        updatedAt: sql`now()`,
      })
      .where(and(eq(run.id, runId), inArray(run.status, ['queued', 'running', 'waiting'])))
      .returning();
    return rows[0] ? this.toRun(rows[0]) : null;
  }

  async listRunsForConversation(conversationId: string): Promise<Run[]> {
    const rows = await this.db
      .select()
      .from(run)
      .where(eq(run.conversationId, conversationId))
      .orderBy(asc(run.createdAt));
    return this.toRuns(rows);
  }

  async listRuns(tenantId: string, filter: RunFilter & { limit: number }): Promise<Run[]> {
    const rows = await this.db
      .select()
      .from(run)
      .where(
        and(
          eq(run.tenantId, tenantId),
          filter.status && filter.status.length > 0 ? inArray(run.status, filter.status) : undefined,
          filter.processName ? eq(run.processName, filter.processName) : undefined,
          filter.processKind ? eq(run.processKind, filter.processKind) : undefined,
        ),
      )
      .orderBy(desc(run.createdAt))
      .limit(filter.limit);
    return this.toRuns(rows);
  }

  // ── frames ──────────────────────────────────────────────────────────────

  /**
   * One statement for every case: a new frame (the run's counter bumped under
   * its row lock, so sibling steps never share a seq), a retry or a lapsed
   * lease taken up as the next attempt, a frame back from `resource_wait`
   * resumed on the same attempt, or one already running handed back as is.
   * Each start or resume writes its frame event in the same statement.
   */
  async openFrame(input: OpenFrame): Promise<{ frame: Frame; reused: boolean }> {
    const opened = this.together() === input.runId ? await this.frameOpens.add(input.runId, input) : (await this.openFrames([input]))[0];
    if (!opened) throw new Error(`frame ${input.key} of run ${input.runId} was neither opened nor found`);
    return opened;
  }

  /** The update and its frame event in one statement: the bumped `event_seq` is the event's. */
  async finishFrame(frameId: string, patch: FinishFrame, fence?: FrameFence): Promise<Frame | null> {
    const run = this.together();
    const finish = { frameId, patch, fence };
    return run ? this.frameFinishes.add(run, finish) : ((await this.finishFrames([finish]))[0] ?? null);
  }

  /** The run whose steps this call goes together with, when its writes may wait to go with theirs. */
  private together(): string | null {
    return this.uow.inTransaction ? null : Together.current();
  }

  /**
   * Frames of one run, in one statement for every case: a new frame (the
   * run's counter bumped under its row lock, so sibling steps never share a
   * seq, and taken in the order asked), a retry or a lapsed lease taken up as
   * the next attempt, a frame back from `resource_wait` resumed on the same
   * attempt, or one already running handed back as is. Each start or resume
   * writes its frame event in the same statement.
   */
  private async openFrames(inputs: OpenFrame[]): Promise<{ frame: Frame; reused: boolean }[]> {
    // One statement would tell both openers of a key they opened it. In turn, the second is handed it as reused.
    if (new Set(inputs.map((input) => input.key)).size < inputs.length) {
      const out: { frame: Frame; reused: boolean }[] = [];
      for (const input of inputs) out.push(...(await this.openFrames([input])));
      return out;
    }
    const runId = inputs[0]!.runId;
    const now = this.clock.now();
    const rows = inputs.map((input, ord) => ({
      ord,
      id: FrameId.forRun(runId).value,
      tenant_id: input.tenantId,
      key: input.key,
      kind: input.kind,
      input: input.input === undefined ? null : input.input,
      lease_until: new Date(now.getTime() + input.leaseMs).toISOString(),
      leased_by: input.leasedBy ?? null,
    }));
    const result = await this.db.execute<RawFrameRow & { how: 'opened' | 'reused' }>(sql`
      WITH x AS (
        SELECT * FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
          AS x(ord int, id text, tenant_id text, key text, kind text, input jsonb, lease_until timestamptz, leased_by text)
      ), existing AS (
        SELECT f.* FROM frame f WHERE f.run_id = ${runId} AND f.key IN (SELECT key FROM x) ORDER BY f.key FOR UPDATE
      ), resumed AS (
        UPDATE frame SET
          status = 'running',
          attempt = CASE WHEN e.status = 'resource_wait' THEN e.attempt ELSE e.attempt + 1 END,
          next_attempt_at = CASE WHEN e.status = 'resource_wait' THEN frame.next_attempt_at ELSE NULL END,
          lease_until = x.lease_until,
          leased_by = x.leased_by,
          event_seq = frame.event_seq + 1
        FROM existing e JOIN x ON x.key = e.key
        WHERE frame.run_id = ${runId} AND frame.id = e.id
          AND (e.status IN ('retry_wait', 'resource_wait') OR (e.status = 'running' AND e.lease_until < ${now.toISOString()}::timestamptz))
        RETURNING frame.*, e.status AS was
      ), fresh AS (
        SELECT x.*, row_number() OVER (ORDER BY x.ord) AS n, count(*) OVER () AS total
        FROM x WHERE x.key NOT IN (SELECT key FROM existing)
      ), counter AS (
        UPDATE run SET frame_seq = frame_seq + (SELECT count(*) FROM fresh)
        WHERE id = ${runId} AND EXISTS (SELECT 1 FROM fresh)
        RETURNING frame_seq
      ), inserted AS (
        INSERT INTO frame (id, run_id, tenant_id, seq, key, kind, status, attempt, input, lease_until, leased_by, event_seq)
        SELECT fresh.id, ${runId}, fresh.tenant_id, counter.frame_seq - fresh.total + fresh.n, fresh.key, fresh.kind, 'running', 1,
          fresh.input, fresh.lease_until, fresh.leased_by, 1
        FROM fresh, counter
        ON CONFLICT (run_id, key) DO NOTHING
        RETURNING *
      ), events AS (
        INSERT INTO frame_event (run_id, frame_id, seq, type, payload)
        SELECT run_id, id, event_seq, CASE WHEN was = 'resource_wait' THEN 'resume' ELSE 'start' END, jsonb_build_object('attempt', attempt) FROM resumed
        UNION ALL
        SELECT run_id, id, event_seq, 'start', jsonb_build_object('attempt', 1) FROM inserted
      )
      SELECT 'opened' AS how, id, run_id, tenant_id, seq, key, kind, status, attempt, input, output, error, checkpoint, next_attempt_at, lease_until, leased_by, event_seq, started_at, ended_at FROM resumed
      UNION ALL
      SELECT 'opened', id, run_id, tenant_id, seq, key, kind, status, attempt, input, output, error, checkpoint, next_attempt_at, lease_until, leased_by, event_seq, started_at, ended_at FROM inserted
      UNION ALL
      SELECT 'reused', id, run_id, tenant_id, seq, key, kind, status, attempt, input, output, error, checkpoint, next_attempt_at, lease_until, leased_by, event_seq, started_at, ended_at FROM existing
      WHERE id NOT IN (SELECT id FROM resumed)
    `);
    const byKey = new Map(result.rows.map((row) => [String(row.key), row]));
    const out: { frame: Frame; reused: boolean }[] = [];
    for (const input of inputs) {
      const row = byKey.get(input.key);
      if (row) {
        out.push({ frame: toFrame(fromRawFrame(row)), reused: row.how === 'reused' });
        continue;
      }
      // Lost the insert to another pod opening the same key at once: theirs is the one.
      const [theirs] = await this.db
        .select()
        .from(frame)
        .where(and(eq(frame.runId, input.runId), eq(frame.key, input.key)))
        .limit(1);
      if (!theirs) throw new Error(`frame ${input.key} of run ${input.runId} was neither opened nor found`);
      out.push({ frame: toFrame(theirs), reused: true });
    }
    return out;
  }

  /** Each frame's update and its frame event, in one statement for all of them. Null where the fence no longer held. */
  private async finishFrames(finishes: { frameId: string; patch: FinishFrame; fence?: FrameFence }[]): Promise<(Frame | null)[]> {
    // An UPDATE ... FROM writes a row once however many inputs match it: two finishes of one frame go in turn.
    if (new Set(finishes.map((finish) => finish.frameId)).size < finishes.length) {
      const out: (Frame | null)[] = [];
      for (const finish of finishes) out.push(...(await this.finishFrames([finish])));
      return out;
    }
    const rows = finishes.map(({ frameId, patch, fence }) => ({
      id: frameId,
      status: patch.status,
      // Whether to write each: a patch that leaves one out leaves it as it is.
      set_output: patch.output !== undefined,
      output: patch.output ?? null,
      set_error: patch.error !== undefined,
      error: patch.error ?? null,
      set_checkpoint: patch.checkpoint !== undefined,
      checkpoint: patch.checkpoint ?? null,
      next_attempt_at: patch.nextAttemptAt?.toISOString() ?? null,
      terminal: isTerminalFrame(patch.status),
      fenced: fence !== undefined,
      attempt: fence?.attempt ?? null,
      leased_by: fence?.leasedBy ?? null,
    }));
    const result = await this.db.execute<RawFrameRow>(sql`
      WITH x AS (
        SELECT * FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
          AS x(id text, status text, set_output boolean, output jsonb, set_error boolean, error jsonb, set_checkpoint boolean, checkpoint jsonb,
               next_attempt_at timestamptz, terminal boolean, fenced boolean, attempt int, leased_by text)
      ), updated AS (
        UPDATE frame f SET
          status = x.status,
          output = CASE WHEN x.set_output THEN x.output ELSE f.output END,
          error = CASE WHEN x.set_error THEN x.error ELSE f.error END,
          checkpoint = CASE WHEN x.set_checkpoint THEN x.checkpoint ELSE f.checkpoint END,
          next_attempt_at = x.next_attempt_at,
          lease_until = NULL,
          -- Nobody is running it any more; a reclaim keyed on the pod must not find it.
          leased_by = NULL,
          ended_at = CASE WHEN x.terminal THEN now() ELSE f.ended_at END,
          event_seq = f.event_seq + 1
        FROM x
        WHERE f.id = x.id AND ${byIds('f', finishes.map((finish) => finish.frameId), FrameId.runOf)}
          AND (NOT x.fenced OR (f.status = 'running' AND f.attempt = x.attempt AND f.leased_by IS NOT DISTINCT FROM x.leased_by))
        RETURNING f.*, x.error AS event_payload
      ), event AS (
        INSERT INTO frame_event (run_id, frame_id, seq, type, payload)
        SELECT run_id, id, event_seq, status, event_payload FROM updated
      )
      SELECT * FROM updated
    `);
    const byId = new Map(
      result.rows.map(({ event_payload: _payload, ...row }) => [String(row.id), toFrame(fromRawFrame(row))] as const),
    );
    return finishes.map(({ frameId }) => byId.get(frameId) ?? null);
  }

  async setFrameCheckpoint(frameId: string, checkpoint: Record<string, unknown>, fence?: FrameFence): Promise<boolean> {
    const rows = await this.db
      .update(frame)
      .set({ checkpoint: sql`COALESCE(${frame.checkpoint}, '{}'::jsonb) || ${JSON.stringify(checkpoint)}::jsonb` })
      .where(and(byIds('frame', [frameId], FrameId.runOf), fenced(fence)))
      .returning({ id: frame.id });
    return rows.length > 0;
  }

  async renewFrameLease(frameId: string, leaseUntil: Date, fence?: FrameFence): Promise<boolean> {
    const rows = await this.db
      .update(frame)
      .set({ leaseUntil })
      .where(and(byIds('frame', [frameId], FrameId.runOf), eq(frame.status, 'running'), fenced(fence)))
      .returning({ id: frame.id });
    return rows.length > 0;
  }

  async recordFrameEvent(frameId: string, type: string, payload?: unknown): Promise<void> {
    // One statement: the counter bump locks the frame row, so a finish racing
    // a reclaim on the same frame cannot both take the next seq.
    await this.db.execute(sql`
      WITH bumped AS (
        UPDATE ${frame} SET event_seq = event_seq + 1 WHERE ${byIds('frame', [frameId], FrameId.runOf)} RETURNING run_id, id, event_seq
      )
      INSERT INTO ${frameEvent} (run_id, frame_id, seq, type, payload)
      SELECT run_id, id, event_seq, ${type}, ${payload == null ? null : JSON.stringify(payload)}::jsonb FROM bumped
    `);
  }

  /** The run, its frames without their input and checkpoint, and its interrupts: one round trip, every advance. */
  async loadRunForPlanning(runId: string, options: { readPause?: boolean } = {}) {
    const result = await this.db.execute<{ run: Record<string, unknown> | null; frames: Record<string, unknown>[]; interrupts: Record<string, unknown>[]; paused: boolean }>(sql`
      -- The run row read once: under load its page is among the most contended.
      SELECT
        to_jsonb(r) AS run,
        COALESCE((SELECT jsonb_agg(to_jsonb(f) - 'input' - 'checkpoint' ORDER BY f.seq) FROM frame f WHERE f.run_id = ${runId}), '[]'::jsonb) AS frames,
        COALESCE((SELECT jsonb_agg(to_jsonb(i) ORDER BY i.created_at) FROM interrupt i WHERE i.run_id = ${runId}), '[]'::jsonb) AS interrupts,
        ${options.readPause ? sql`r.id IS NOT NULL AND ${pausedRun('r')}` : sql`false`} AS paused
      FROM (SELECT 1) one LEFT JOIN run r ON r.id = ${runId}
    `);
    const loaded = result.rows[0];
    if (!loaded?.run) return null;
    const frames = loaded.frames.map((raw): PlannedFrame => {
      const { input: _i, checkpoint: _c, ...planned } = toFrame({ ...fromJsonRow<FrameRow>(raw, FRAME_DATES), input: null, checkpoint: null });
      return planned;
    });
    return {
      run: await this.toRun(fromJsonRow<RunRow>(loaded.run, RUN_DATES)),
      frames,
      interrupts: loaded.interrupts.map((raw) => toInterrupt(fromJsonRow<InterruptRow>(raw, INTERRUPT_DATES))),
      paused: loaded.paused,
    };
  }

  async listFrames(runId: string): Promise<Frame[]> {
    const rows = await Q.frames.execute(this.db, { runId });
    return rows.map(toFrame);
  }

  async getFrame(frameId: string): Promise<Frame | null> {
    const runId = FrameId.runOf(frameId);
    const [row] = runId ? await Q.frameOfRun.execute(this.db, { runId, id: frameId }) : await Q.frame.execute(this.db, { id: frameId });
    return row ? toFrame(row) : null;
  }

  // ── interrupts ──────────────────────────────────────────────────────────

  async interruptsHolding(runId: string, reservationId: string): Promise<Interrupt[]> {
    const rows = await this.db
      .select()
      .from(interrupt)
      .where(
        and(
          eq(interrupt.runId, runId),
          or(
            eq(interrupt.reservationId, reservationId),
            sql`${interrupt.settledHolds} @> ${JSON.stringify([{ reservationId }])}::jsonb`,
          ),
        ),
      )
      .orderBy(asc(interrupt.createdAt));
    return rows.map(toInterrupt);
  }

  async openInterrupts(inputs: NewInterrupt[]): Promise<Interrupt[]> {
    if (inputs.length === 0) return [];
    const inserted = await this.db
      .insert(interrupt)
      .values(
        inputs.map((input) => ({
          id: input.id || InterruptId.forRun(input.runId).value,
          runId: input.runId,
          rootRunId: input.rootRunId,
          tenantId: input.tenantId,
          frameId: input.frameId,
          kind: input.kind,
          status: 'open',
          key: input.key,
          payload: input.payload,
          ...holdColumns(input.hold, input.claims),
          dueAt: input.dueAt ?? null,
        })),
      )
      .onConflictDoNothing({ target: [interrupt.runId, interrupt.key] })
      .returning();

    // What was written comes back from the insert; only an open repeated
    // (the key already there, a retried step) is read, and is the earlier one.
    const written = new Map(inserted.map((row) => [`${row.runId}\u0000${row.key}`, toInterrupt(row)]));
    const out: Interrupt[] = [];
    for (const input of inputs) {
      const found = written.get(`${input.runId}\u0000${input.key}`) ?? (await this.findInterrupt(input.runId, input.key));
      if (found) out.push(found);
    }
    return out;
  }

  /**
   * `openInterrupts`, with each new tool call that is ready for a worker (on
   * a queue, not waiting on an approval or a retry) offered as it is
   * written: ready, or with a `leaseMs` already handed out on it. `offered`
   * names those. An interrupt already there (a retried step)
   * comes back as `openInterrupts` returns it, not offered.
   */
  async openInterruptsOffering(inputs: NewInterrupt[]): Promise<{ interrupts: Interrupt[]; offered: OfferedCall[] }> {
    if (inputs.length === 0) return { interrupts: [], offered: [] };
    const run = this.together();
    if (run && inputs.every((input) => input.runId === run)) return this.offerings.add(run, inputs);
    return this.offerAll(inputs);
  }

  /** Side-by-side steps' `openInterruptsOffering`, as one: each gets back what it asked for. */
  private async offerTogether(batches: NewInterrupt[][]): Promise<{ interrupts: Interrupt[]; offered: OfferedCall[] }[]> {
    const { interrupts, offered } = await this.offerAll(batches.flat());
    const byKey = new Map(interrupts.map((opened) => [`${opened.runId}\u0000${opened.key}`, opened]));
    const wasOffered = new Map(offered.map((call) => [call.id, call]));
    return batches.map((inputs) => {
      const mine = inputs.flatMap((input) => byKey.get(`${input.runId}\u0000${input.key}`) ?? []);
      return { interrupts: mine, offered: mine.flatMap((opened) => wasOffered.get(opened.id) ?? []) };
    });
  }

  private async offerAll(inputs: NewInterrupt[]): Promise<{ interrupts: Interrupt[]; offered: OfferedCall[] }> {
    const rows = inputs.map((input) => ({
      id: input.id || InterruptId.forRun(input.runId).value,
      run_id: input.runId,
      root_run_id: input.rootRunId,
      tenant_id: input.tenantId,
      frame_id: input.frameId,
      kind: input.kind,
      key: input.key,
      payload: input.payload,
      reservation_id: input.hold?.reservationId ?? null,
      held_claims: input.hold?.heldClaims ?? input.claims ?? null,
      sole_holder: input.hold?.soleHolder === true,
      due_at: input.dueAt?.toISOString() ?? null,
      priority: input.priority ?? null,
      lease_ms: input.leaseMs ?? null,
    }));
    // A call ready for a worker (on a queue, nothing in front of it) is
    // offered by the insert itself: its hand-out columns set as it is written.
    // With a lease, written handed out: a push sender sends it once this
    // commits, and if that never happens the lease lapses and the sweep sends it.
    const result = await this.db.execute<Record<string, unknown>>(sql`
      WITH given AS (
        SELECT g.*, COALESCE((g.payload ->> 'awaitingApproval')::boolean, false) AS asked
        FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
          AS g(id text, run_id text, root_run_id text, tenant_id text, frame_id text, kind text, key text, payload jsonb,
               reservation_id text, held_claims jsonb, sole_holder boolean, due_at timestamptz, priority smallint, lease_ms integer)
      ), checked AS (
        -- The root's overrides, read again as the call is written: one set
        -- since the step read its run says this call asks first after all.
        -- It goes behind an approval and lets go of its share, to claim
        -- again once approved. One key lookup, for tool calls only.
        SELECT given.*, NOT given.asked AND COALESCE(${overrideRequires(sql`o.approvals`, sql`given.payload ->> 'toolName'`)}, false) AS gated
        FROM given
        LEFT JOIN LATERAL (SELECT r.approvals FROM run r WHERE r.id = given.root_run_id AND given.kind = 'tool_call' AND NOT given.asked) o ON true
      ), x AS (
        -- Coalesced: a call with no queue makes the test null, not false, and a
        -- null would fall through the CASEs below to 'ready'.
        SELECT checked.*,
               COALESCE(checked.kind = 'tool_call' AND jsonb_typeof(checked.payload -> 'queue') = 'string'
                 AND COALESCE((checked.payload ->> 'awaitingRetry')::boolean, false) = false, false) AS queued,
               checked.asked OR checked.gated AS approving
        FROM checked
      ), y AS (
        SELECT x.*, x.queued AND NOT x.approving AS offered FROM x
      )
      INSERT INTO interrupt (id, run_id, root_run_id, tenant_id, frame_id, kind, status, key, payload, reservation_id, held_claims, sole_holder, due_at,
                             handout_state, handout_queue, handout_priority, handout_ready_at, handout_lease_until, handouts)
      SELECT x.id, x.run_id, x.root_run_id, x.tenant_id, x.frame_id, x.kind, 'open', x.key,
             CASE WHEN x.gated THEN x.payload || '{"awaitingApproval": true}'::jsonb ELSE x.payload END,
             CASE WHEN x.gated THEN NULL ELSE x.reservation_id END, x.held_claims, x.sole_holder AND NOT x.gated, x.due_at,
             -- Behind an approval: on its queue but 'waiting', which no lease
             -- picks; the approval offers it.
             CASE WHEN x.queued AND x.approving THEN 'waiting' WHEN NOT x.offered THEN NULL WHEN x.lease_ms IS NULL THEN 'ready' ELSE 'leased' END,
             CASE WHEN x.queued THEN x.payload ->> 'queue' END,
             -- The run is read only when the caller did not say its priority: its row is a hot page.
             CASE WHEN x.offered THEN COALESCE(x.priority, (SELECT r.priority FROM run r WHERE r.id = x.run_id), 0) ELSE 0 END,
             CASE WHEN x.offered THEN now() END,
             CASE WHEN x.offered THEN now() + make_interval(secs => x.lease_ms / 1000.0) END,
             CASE WHEN x.offered AND x.lease_ms IS NOT NULL THEN 1 ELSE 0 END
      FROM y AS x
      ON CONFLICT (run_id, key) DO NOTHING
      RETURNING *, handout_state IN ('ready', 'leased') AS offered, CASE WHEN handout_state = 'leased' THEN handout_lease_until END AS offered_lease_until
    `);
    const written = new Map(
      result.rows.map((raw) => {
        const opened = toInterrupt(fromJsonRow<InterruptRow>(raw, INTERRUPT_DATES));
        return [`${opened.runId}\u0000${opened.key}`, opened] as const;
      }),
    );
    const interrupts: Interrupt[] = [];
    for (const input of inputs) {
      const found = written.get(`${input.runId}\u0000${input.key}`) ?? (await this.findInterrupt(input.runId, input.key));
      if (found) interrupts.push(found);
    }
    const offered = result.rows
      .filter((raw) => raw.offered === true)
      .map((raw): OfferedCall => ({ id: String(raw.id), leaseUntil: raw.offered_lease_until ? new Date(raw.offered_lease_until as Date | string) : null }));
    return { interrupts, offered };
  }

  async getInterrupt(id: string): Promise<Interrupt | null> {
    const runId = InterruptId.runOf(id);
    const [row] = runId ? await Q.interruptOfRun.execute(this.db, { runId, id }) : await Q.interrupt.execute(this.db, { id });
    return row ? toInterrupt(row) : null;
  }

  async findInterrupt(runId: string, key: string): Promise<Interrupt | null> {
    const [row] = await Q.interruptByKey.execute(this.db, { runId, key });
    return row ? toInterrupt(row) : null;
  }

  async resolveInterrupt(
    id: string,
    resolution: Record<string, unknown>,
    resolvedBy: string | null,
    status: 'resolved' | 'cancelled' | 'expired' = 'resolved',
  ): Promise<Interrupt | null> {
    const { interrupts } = await this.resolveInterrupts({ resolutions: [{ id, resolution }], resolvedBy, status });
    return interrupts[0] ?? null;
  }

  async resolveInterrupts(input: ResolveInput): Promise<{ interrupts: Interrupt[]; wake: string[] }> {
    if (input.resolutions.length === 0) return { interrupts: [], wake: [] };
    // Not part of a transaction: written with the others arriving while a
    // batch is being written, whoever they are from. Inside a transaction it
    // must commit with it, so goes alone.
    if (!this.uow.inTransaction) return this.resolveBatches.add(input);
    const [result] = await this.resolveBatch([input]);
    return result!;
  }

  /**
   * Several callers' resolutions in one statement, each given back what was
   * its, each row with its own status and checks. An interrupt two of them
   * resolved (a resent result meeting the first, a cancel meeting an answer)
   * is the first one's, written as the first asked; the other is told
   * nothing was resolved, as it would be had they gone one after the other.
   */
  private async resolveBatch(inputs: readonly ResolveInput[]): Promise<{ interrupts: Interrupt[]; wake: string[] }[]> {
    type Row = ResolveInput['resolutions'][number] & { resolvedBy: string | null; status: string; plainToolCallOf: string | null };
    const resolutions = new Map<string, Row>();
    for (const input of inputs) {
      for (const entry of input.resolutions) {
        if (!resolutions.has(entry.id)) resolutions.set(entry.id, { ...entry, resolvedBy: input.resolvedBy, status: input.status ?? 'resolved', plainToolCallOf: input.plainToolCallOf ?? null });
      }
    }
    const byId = (pick: (entry: Row) => unknown) => JSON.stringify(Object.fromEntries([...resolutions].map(([id, entry]) => [id, pick(entry)])));
    // One array parameter, not a placeholder an id: the same statement, and
    // the same cached plan, whatever the batch's size.
    const which = byIds('i', [...resolutions.keys()], InterruptId.runOf);
    // The fast path for a tool result: the guards `InterruptService.resolve`
    // would otherwise read the call to check, in the statement itself. Only
    // on the rows that came as one; the others in the batch have none.
    const plainOf = sql`(${byId((entry) => entry.plainToolCallOf)}::jsonb ->> i.id)`;
    const guard = sql`AND (${plainOf} IS NULL OR (i.tenant_id = ${plainOf} AND i.kind = 'tool_call'
            AND COALESCE((i.payload ->> 'awaitingApproval')::boolean, false) = false
            AND COALESCE((i.payload ->> 'awaitingRetry')::boolean, false) = false
            AND i.payload ? 'conversationId' AND i.payload -> 'conversationId' = 'null'::jsonb))`;
    // Several callers' batch gets one more try at a deadlock, then fails to
    // the group commit, which sends each caller's alone with tries of its own:
    // a smaller statement overlaps less with whatever it keeps meeting.
    const attempts = inputs.length > 1 ? BATCH_CLOSE_ATTEMPTS : CLOSE_ATTEMPTS;
    const { interrupts, wake } = await this.closeOpen(sql`${which} ${guard}`, attempts, {
      status: sql`${byId((entry) => entry.status)}::jsonb ->> i.id`,
      resolution: sql`${byId((entry) => entry.resolution)}::jsonb -> i.id`,
      resolvedBy: sql`${byId((entry) => entry.resolvedBy)}::jsonb ->> i.id`,
      handout: sql`(${byId((entry) => entry.handout ?? null)}::jsonb ->> i.id)::integer`,
    });

    const resolved = new Map(interrupts.map((opened) => [opened.id, opened]));
    const waking = new Set(wake);
    return inputs.map((input) => {
      const mine = input.resolutions.flatMap((entry) => {
        const found = resolved.get(entry.id);
        resolved.delete(entry.id);
        return found ? [found] : [];
      });
      const runs = [...new Set(mine.map((opened) => opened.runId))].filter((runId) => waking.delete(runId));
      return { interrupts: mine, wake: runs };
    });
  }

  /**
   * Closes the open interrupts `which` picks, in one statement with what has
   * to go with that: each one's run marked due (so a resolution whose wake is
   * lost still has the sweeper's attention, and nothing has to look for runs
   * with nothing open). All or none, so there is no crash between them to
   * repair.
   */
  private async closeOpen(which: SQL, attempts: number, each: ResolutionColumns): Promise<{ interrupts: Interrupt[]; wake: string[] }> {
    // Locking interrupt and run rows, it can meet another statement
    // locking some of them in another order, rarely, and lose a deadlock. It
    // is all or nothing and only closes what is still open, so it is asked
    // again rather than failing the resolve: a tool worker's failed result
    // would leave its call out until the lease lapsed.
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.closeOpenOnce(which, each);
      } catch (error) {
        if (attempt >= attempts || !isDeadlock(error)) throw error;
      }
    }
  }

  private async closeOpenOnce(which: SQL, each: ResolutionColumns): Promise<{ interrupts: Interrupt[]; wake: string[] }> {
    // Rows are locked in id order, interrupts first and then runs, so two
    // batches that overlap queue on each other rather than deadlock.
    const result = await this.db.execute<Record<string, unknown>>(sql`
      WITH picked AS (
        SELECT i.run_id, i.id FROM interrupt i
        WHERE ${which} AND i.status = 'open'
        ORDER BY i.id
        FOR UPDATE
      ), resolved AS (
        UPDATE interrupt i
        SET status = ${each.status}, resolution = ${each.resolution}, resolved_by = ${each.resolvedBy}, resolved_handout = ${each.handout}, resolved_at = now()
        WHERE (i.run_id, i.id) IN (SELECT run_id, id FROM picked) AND i.status = 'open'
        RETURNING i.*
      ), held AS (
        -- A run already due with no advance on it only needs this resolution
        -- seen by the advance that leases it. A share lock does that: the
        -- lease's update waits for it, so reads the run after this commits.
        -- Sibling resolutions (a map's fan-out) share it rather than queue on
        -- the row. Re-checked on the row as it is after any wait, so one
        -- that waited out a lease finds it leased and stamps below.
        SELECT run.id FROM run
        WHERE run.id IN (SELECT run_id FROM resolved) AND run.leased_by IS NULL AND run.next_wake_at <= now()
        ORDER BY run.id
        FOR SHARE
      ), stamping AS (
        SELECT run.id FROM run
        WHERE run.id IN (SELECT run_id FROM resolved) AND run.id NOT IN (SELECT id FROM held)
        ORDER BY run.id
        FOR UPDATE
      ), due AS (
        -- Not due, or an advance holds it: stamped, which an advance keeps.
        -- Not skipped for a run that looked due: a lease could clear the
        -- stamp and read the run before this commits, then release it with
        -- nothing due and the resolution never seen.
        UPDATE run SET next_wake_at = now()
        WHERE run.id IN (SELECT id FROM stamping)
        RETURNING run.id, (run.leased_by IS NULL OR run.lease_until < now()) AS idle
      )
      -- woke: this resolution made an idle run due, so it is the one to wake it.
      -- A run found already due with no advance on it has a wake coming; one
      -- an advance holds is woken by that advance letting go of it due.
      SELECT resolved.*, resolved.run_id IN (SELECT id FROM due WHERE idle) AS woke FROM resolved
    `);
    const interrupts = result.rows.map((raw) => toInterrupt(fromJsonRow<InterruptRow>(raw, INTERRUPT_DATES)));
    const wake = [...new Set(result.rows.filter((raw) => raw.woke === true).map((raw) => String(raw.run_id)))];
    return { interrupts, wake };
  }

  async patchInterruptPayload(id: string, patch: Record<string, unknown>, hold: HoldPatch = {}): Promise<Interrupt | null> {
    const rows = await this.db
      .update(interrupt)
      .set({
        payload: sql`${interrupt.payload} || ${JSON.stringify(patch)}::jsonb`,
        ...(hold.reservationId !== undefined ? { reservationId: hold.reservationId } : {}),
        ...(hold.settledHolds !== undefined ? { settledHolds: hold.settledHolds } : {}),
      })
      .where(and(byIds('interrupt', [id], InterruptId.runOf), eq(interrupt.status, 'open')))
      .returning();
    return rows[0] ? toInterrupt(rows[0]) : null;
  }

  async cancelOpenInterrupts(runId: string, reason: string): Promise<Interrupt[]> {
    const rows = await this.db
      .update(interrupt)
      .set({ status: 'cancelled', resolution: { reason }, resolvedAt: sql`now()` })
      .where(and(eq(interrupt.runId, runId), eq(interrupt.status, 'open')))
      .returning();
    return rows.map(toInterrupt);
  }

  async listOpenInterruptsUnderRoot(rootRunId: string): Promise<Interrupt[]> {
    const rows = await this.db
      .select()
      .from(interrupt)
      .where(and(eq(interrupt.rootRunId, rootRunId), eq(interrupt.status, 'open')))
      .orderBy(asc(interrupt.createdAt));
    return rows.map(toInterrupt);
  }

  async heldReservations(reservationIds: readonly string[]): Promise<Set<string>> {
    if (reservationIds.length === 0) return new Set();
    const ids = `{${reservationIds.join(',')}}`;
    const result = await this.db.execute<{ id: string }>(sql`
      SELECT i.reservation_id AS id
      FROM interrupt i
      WHERE i.status = 'open' AND i.reservation_id = ANY(${ids}::text[])
      UNION
      SELECT f.output ->> 'id' AS id
      FROM frame f JOIN run r ON r.id = f.run_id
      WHERE f.key = ${FrameKeys.admit()} AND f.output ->> 'id' = ANY(${ids}::text[])
        AND r.status NOT IN ('completed', 'failed', 'cancelled')
    `);
    return new Set(result.rows.map((row) => row.id));
  }

  async listOpenInterrupts(filter: {
    tenantId: string;
    kind?: Interrupt['kind'];
    payloadEquals?: PayloadEquals;
    rootRunId?: string;
    groupKey?: string;
  }): Promise<Interrupt[]> {
    const rows = await this.db
      .select()
      .from(interrupt)
      .where(
        and(
          eq(interrupt.tenantId, filter.tenantId),
          eq(interrupt.status, 'open'),
          filter.kind ? eq(interrupt.kind, filter.kind) : undefined,
          filter.rootRunId ? eq(interrupt.rootRunId, filter.rootRunId) : undefined,
          filter.groupKey !== undefined ? sql`EXISTS (SELECT 1 FROM run r WHERE r.id = ${interrupt.runId} AND r.group_key = ${filter.groupKey})` : undefined,
          // The key as a literal, not a parameter: only then does the
          // expression match the partial index's `payload ->> 'event'`.
          filter.payloadEquals ? sql`${interrupt.payload} ->> ${sql.raw(`'${filter.payloadEquals.key}'`)} = ${filter.payloadEquals.value}` : undefined,
        ),
      )
      .orderBy(asc(interrupt.createdAt));
    return rows.map(toInterrupt);
  }

  // ── groups ──────────────────────────────────────────────────────────────

  async touchGroup(tenantId: string, groupKey: string): Promise<void> {
    await this.db
      .insert(runGroup)
      .values({ tenantId, groupKey })
      .onConflictDoUpdate({ target: [runGroup.tenantId, runGroup.groupKey], set: { touchedAt: sql`now()` } });
  }

  /**
   * The group's row, written the first time this pod starts a run under the
   * key. Not touched after: a run started is activity `staleOpenGroups` reads
   * from `run.created_at`, so no start writes the group's row.
   */
  private async openGroup(tenantId: string, groupKey: string): Promise<void> {
    const id = `${tenantId}\0${groupKey}`;
    if (this.groups.has(id)) return;
    await this.db.insert(runGroup).values({ tenantId, groupKey }).onConflictDoNothing();
    if (!this.uow.inTransaction) remember(this.groups, id, true);
  }

  async closeGroup(tenantId: string, groupKey: string): Promise<boolean> {
    const rows = await this.db
      .update(runGroup)
      .set({ status: 'closed', closedAt: sql`now()` })
      .where(and(eq(runGroup.tenantId, tenantId), eq(runGroup.groupKey, groupKey), eq(runGroup.status, 'open')))
      .returning({ groupKey: runGroup.groupKey });
    return rows.length > 0;
  }

  async getGroup(tenantId: string, groupKey: string): Promise<RunGroup | null> {
    const [row] = await this.db
      .select()
      .from(runGroup)
      .where(and(eq(runGroup.tenantId, tenantId), eq(runGroup.groupKey, groupKey)))
      .limit(1);
    return row ? toGroup(row) : null;
  }

  async countGroupRuns(tenantId: string, groupKey: string): Promise<Partial<Record<RunStatus, number>>> {
    const rows = await this.db
      .select({ status: run.status, count: sql<number>`count(*)::int` })
      .from(run)
      .where(and(eq(run.tenantId, tenantId), eq(run.groupKey, groupKey), isNull(run.parentRunId)))
      .groupBy(run.status);
    return Object.fromEntries(rows.map((row) => [row.status, row.count]));
  }

  async groupHasActiveRoots(tenantId: string, groupKey: string): Promise<boolean> {
    const rows = await this.db
      .select({ id: run.id })
      .from(run)
      .where(and(eq(run.tenantId, tenantId), eq(run.groupKey, groupKey), inArray(run.status, ACTIVE), isNull(run.parentRunId)))
      .limit(1);
    return rows.length > 0;
  }

  async markGroupSettled(tenantId: string, groupKey: string): Promise<boolean> {
    const rows = await this.db
      .update(runGroup)
      .set({ settledAt: sql`now()` })
      .where(and(eq(runGroup.tenantId, tenantId), eq(runGroup.groupKey, groupKey), isNull(runGroup.settledAt)))
      .returning({ groupKey: runGroup.groupKey });
    return rows.length > 0;
  }

  // ── run controls ────────────────────────────────────────────────────────

  async requestCancelIn(tenantId: string, groupKey: string | null, reason: string): Promise<Run[]> {
    const now = this.clock.now().toISOString();
    const rows = await this.db
      .update(run)
      .set({
        cancelRequestedAt: sql`COALESCE(${run.cancelRequestedAt}, ${now}::timestamptz)`,
        cancelReason: sql`COALESCE(${run.cancelReason}, ${reason})`,
        nextWakeAt: sql`${now}::timestamptz`,
        updatedAt: sql`now()`,
      })
      .where(inTarget(tenantId, groupKey))
      .returning();
    return this.toRuns(rows);
  }

  async markDueIn(tenantId: string, groupKey: string | null): Promise<string[]> {
    const rows = await this.db
      .update(run)
      .set({ nextWakeAt: this.clock.now(), updatedAt: sql`now()` })
      .where(inTarget(tenantId, groupKey))
      .returning({ id: run.id });
    return rows.map((row) => row.id);
  }

  // ── sweeper ─────────────────────────────────────────────────────────────

  async expiredRunningFrames(now: Date, limit: number): Promise<Frame[]> {
    const rows = await this.db
      .select()
      .from(frame)
      .where(and(eq(frame.status, 'running'), lt(frame.leaseUntil, now)))
      .orderBy(asc(frame.leaseUntil))
      .limit(limit);
    return rows.map(toFrame);
  }

  async framesRunningOn(podId: string, limit: number): Promise<Frame[]> {
    const rows = await this.db
      .select()
      .from(frame)
      .where(and(eq(frame.status, 'running'), eq(frame.leasedBy, podId)))
      .limit(limit);
    return rows.map(toFrame);
  }

  async acquireSweepLease(podId: string, leaseMs: number): Promise<boolean> {
    const until = new Date(this.clock.now().getTime() + leaseMs);
    const rows = await this.db
      .insert(sweepLease)
      .values({ name: 'sweeper', leasedBy: podId, leaseUntil: until })
      .onConflictDoUpdate({
        target: sweepLease.name,
        set: { leasedBy: podId, leaseUntil: until },
        setWhere: or(lt(sweepLease.leaseUntil, this.clock.now()), eq(sweepLease.leasedBy, podId)),
      })
      .returning({ leasedBy: sweepLease.leasedBy });
    return rows.length > 0;
  }

  async releaseRunsHeldBy(podId: string): Promise<string[]> {
    const rows = await this.db
      .update(run)
      // Due now: the reaper wakes them too, and if that is lost the sweeper finds them.
      .set({ leasedBy: null, leaseUntil: null, nextWakeAt: sql`now()`, updatedAt: sql`now()` })
      .where(eq(run.leasedBy, podId))
      .returning({ id: run.id });
    return rows.map((row) => row.id);
  }

  async dueInterrupts(now: Date, limit: number): Promise<Interrupt[]> {
    const rows = await this.db
      .select()
      .from(interrupt)
      .where(and(eq(interrupt.status, 'open'), lte(interrupt.dueAt, now)))
      .orderBy(asc(interrupt.dueAt))
      .limit(limit);
    return rows.map(toInterrupt);
  }

  /**
   * The repair query. A run is owed a wake when it is active and either its
   * `next_wake_at` has passed with no live lease on it, or an advance holding
   * it died and its lease ran out. Everything that makes a run need an
   * advance keeps `next_wake_at` so: created, an interrupt resolved, a cancel
   * asked for, a pod reaped, and parking (a timer, a retry, a lease to
   * check on). So this reads two partial indexes, not every active run.
   */
  async runsNeedingWake(now: Date, limit: number): Promise<Run[]> {
    const rows = await this.db
      .select()
      .from(run)
      .where(
        and(
          inArray(run.status, ACTIVE),
          or(
            and(lte(run.nextWakeAt, now), or(isNull(run.leaseUntil), lt(run.leaseUntil, now))),
            and(isNotNull(run.leasedBy), lt(run.leaseUntil, now)),
          ),
        ),
      )
      .orderBy(desc(run.priority), desc(run.turnsCompleted), asc(run.createdAt))
      .limit(limit);
    return this.toRuns(rows);
  }

  async staleOpenGroups(before: Date, limit: number): Promise<RunGroup[]> {
    const rows = await this.db
      .select()
      .from(runGroup)
      .where(
        and(
          eq(runGroup.status, 'open'),
          lt(runGroup.touchedAt, before),
          sql`NOT EXISTS (
            SELECT 1 FROM ${run} r
            WHERE r.tenant_id = ${runGroup.tenantId} AND r.group_key = ${runGroup.groupKey}
              AND r.created_at >= ${before.toISOString()}::timestamptz
          )`,
        ),
      )
      .limit(limit);
    return rows.map(toGroup);
  }
}

/** The unfinished runs of a tenant, or of one group in it. */
function inTarget(tenantId: string, groupKey: string | null): SQL | undefined {
  return and(eq(run.tenantId, tenantId), groupKey === null ? undefined : eq(run.groupKey, groupKey), inArray(run.status, ACTIVE));
}

function runPatch(patch: RunPatch): Partial<typeof run.$inferInsert> {
  const set: Partial<typeof run.$inferInsert> = {};
  if (patch.status !== undefined) set.status = patch.status;
  if (patch.output !== undefined) set.output = patch.output;
  if (patch.error !== undefined) set.error = patch.error;
  if (patch.conversationId !== undefined) set.conversationId = patch.conversationId;
  if (patch.turnsCompleted !== undefined) set.turnsCompleted = patch.turnsCompleted;
  if (patch.cancelRequestedAt !== undefined) set.cancelRequestedAt = patch.cancelRequestedAt;
  if (patch.cancelReason !== undefined) set.cancelReason = patch.cancelReason;
  if (patch.nextWakeAt !== undefined) set.nextWakeAt = patch.nextWakeAt;
  if (patch.startedAt !== undefined) set.startedAt = patch.startedAt;
  if (patch.endedAt !== undefined) set.endedAt = patch.endedAt;
  if (patch.metadata !== undefined) set.metadata = patch.metadata;
  return set;
}

const REMEMBERED = 10_000;

/** Past the bound it starts over: rereading what was dropped is cheap, and rare. */
function remember<K, V>(cache: Map<K, V>, key: K, value: V): void {
  if (cache.size >= REMEMBERED) cache.clear();
  cache.set(key, value);
}

function toRun(row: RunRow, definition: ProcessDefinition): Run {
  return {
    id: row.id,
    tenantId: row.tenantId,
    processKind: row.processKind as Run['processKind'],
    processName: row.processName,
    status: row.status as RunStatus,
    groupKey: row.groupKey,
    idempotencyKey: row.idempotencyKey,
    idempotencyHash: row.idempotencyHash,
    parentRunId: row.parentRunId,
    parentInterruptId: row.parentInterruptId,
    rootRunId: row.rootRunId,
    depth: row.depth,
    trigger: row.trigger as Run['trigger'],
    priority: row.priority,
    definition,
    input: row.input,
    output: row.output,
    error: (row.error as Run['error']) ?? null,
    conversationId: row.conversationId,
    turnsCompleted: row.turnsCompleted,
    cancelRequestedAt: row.cancelRequestedAt,
    cancelReason: row.cancelReason,
    leasedBy: row.leasedBy,
    leaseUntil: row.leaseUntil,
    wakeRequested: row.wakeRequested,
    nextWakeAt: row.nextWakeAt,
    metadata: (row.metadata as Record<string, unknown>) ?? {},
    toolQueue: row.toolQueue,
    firstGrantedAt: row.firstGrantedAt,
    approvals: (row.approvals as RunApprovals | null) ?? null,
    inboxSeq: row.inboxSeq,
    queuedSeq: row.queuedSeq,
    followUpRunId: row.followUpRunId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    startedAt: row.startedAt,
    endedAt: row.endedAt,
  };
}

/** The fence as SQL: the running attempt it names, by this pod. No fence, no condition. */
function fenced(fence: FrameFence | undefined) {
  if (!fence) return undefined;
  return and(
    eq(frame.status, 'running'),
    eq(frame.attempt, fence.attempt),
    fence.leasedBy === null ? isNull(frame.leasedBy) : eq(frame.leasedBy, fence.leasedBy),
  );
}

/** A row as a raw statement or `to_jsonb` gives it: snake_case, timestamps as text. */
type RawFrameRow = Record<string, unknown>;

const FRAME_DATES = ['nextAttemptAt', 'leaseUntil', 'startedAt', 'endedAt'];
const RUN_DATES = ['cancelRequestedAt', 'leaseUntil', 'nextWakeAt', 'createdAt', 'updatedAt', 'startedAt', 'endedAt', 'firstGrantedAt'];
const INTERRUPT_DATES = ['dueAt', 'createdAt', 'resolvedAt'];

/** An interrupt read back as `to_jsonb(i)`, for a statement that returns it beside something else. */
export function interruptFromJson(raw: Record<string, unknown>): Interrupt {
  return toInterrupt(fromJsonRow<InterruptRow>(raw, INTERRUPT_DATES));
}

/** A raw row as Drizzle's: camelCase keys, the named columns as `Date`s. */
function fromJsonRow<T>(raw: Record<string, unknown>, dates: readonly string[]): T {
  const row: Record<string, unknown> = {};
  for (const [column, value] of Object.entries(raw)) {
    const key = column.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase());
    row[key] = value !== null && dates.includes(key) ? new Date(value as string) : value;
  }
  return row as T;
}

function fromRawFrame(row: RawFrameRow): FrameRow {
  return fromJsonRow<FrameRow>(row, FRAME_DATES);
}

function toFrame(row: FrameRow): Frame {
  return {
    id: row.id,
    runId: row.runId,
    tenantId: row.tenantId,
    seq: row.seq,
    key: row.key,
    kind: row.kind,
    status: row.status as Frame['status'],
    attempt: row.attempt,
    input: row.input,
    output: row.output,
    error: (row.error as Frame['error']) ?? null,
    checkpoint: (row.checkpoint as Record<string, unknown> | null) ?? null,
    nextAttemptAt: row.nextAttemptAt,
    leaseUntil: row.leaseUntil,
    leasedBy: row.leasedBy,
    startedAt: row.startedAt,
    endedAt: row.endedAt,
  };
}

export function toInterrupt(row: InterruptRow): Interrupt {
  return {
    id: row.id,
    runId: row.runId,
    rootRunId: row.rootRunId,
    tenantId: row.tenantId,
    frameId: row.frameId,
    kind: row.kind as Interrupt['kind'],
    status: row.status as Interrupt['status'],
    key: row.key,
    payload: (row.payload as Record<string, unknown>) ?? {},
    reservationId: row.reservationId,
    heldClaims: (row.heldClaims as ResourceClaim[] | null) ?? [],
    soleHolder: row.soleHolder,
    settledHolds: (row.settledHolds as SettledHold[] | null) ?? [],
    resolution: (row.resolution as Record<string, unknown> | null) ?? null,
    resolvedBy: row.resolvedBy,
    resolvedHandout: row.resolvedHandout ?? null,
    dueAt: row.dueAt,
    createdAt: row.createdAt,
    resolvedAt: row.resolvedAt,
  };
}

/** A new interrupt's hold, as its columns: or claims with no reservation yet, for a call awaiting approval. */
/**
 * `overridesSay(approvals, tool) === 'require'` in SQL: the run's override,
 * then the conversation's, a named tool before `'*'`. Null when neither says.
 * Keep it with `domain/approval.ts`.
 */
function overrideRequires(approvals: SQL, tool: SQL): SQL {
  const layer = (name: 'run' | 'conversation') => {
    const scope = sql.raw(`'${name}'`);
    return sql`
    WHEN jsonb_typeof(${approvals} -> ${scope} -> 'require') = 'array' AND (${approvals} -> ${scope} -> 'require') ? (${tool}) THEN true
    WHEN jsonb_typeof(${approvals} -> ${scope} -> 'allow') = 'array' AND (${approvals} -> ${scope} -> 'allow') ? (${tool}) THEN false
    WHEN ${approvals} -> ${scope} ->> 'require' = '*' THEN true
    WHEN ${approvals} -> ${scope} ->> 'allow' = '*' THEN false`;
  };
  return sql`(CASE ${layer('run')} ${layer('conversation')} END)`;
}

function holdColumns(hold: InterruptHold | undefined, claims?: ResourceClaim[]) {
  return { reservationId: hold?.reservationId ?? null, heldClaims: hold?.heldClaims ?? claims ?? null, soleHolder: hold?.soleHolder === true };
}

function toGroup(row: RunGroupRow): RunGroup {
  return {
    tenantId: row.tenantId,
    groupKey: row.groupKey,
    status: row.status as RunGroup['status'],
    touchedAt: row.touchedAt,
    closedAt: row.closedAt,
    settledAt: row.settledAt,
  };
}

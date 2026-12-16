import { Inject, Injectable } from '@nestjs/common';
import { sql, type SQL } from 'drizzle-orm';
import { UNIT_OF_WORK, type UnitOfWork } from '../../../database/unit-of-work.js';
import { InterruptId } from '../../../kernel/index.js';
import type { PauseCheck } from '../../application/ports.js';
import type { LeaseOrder, HandOutEntry, HandedOut, ToolHandOutStore } from '../../application/tool-hand-outs.js';
import { interruptFromJson } from './postgres-harness-store.js';
import { byIds } from './run-scoped.js';

interface LeasedRow extends Record<string, unknown> {
  handout_queue: string;
  handouts: number;
  handout_lease_until: Date | string;
  interrupt: Record<string, unknown>;
  n: number | string;
}

interface EntryRow extends Record<string, unknown> {
  id: string;
  tenant_id: string;
  handout_queue: string;
  tool_name: string;
}

/** A call that may be handed out: its interrupt open, nothing in front of it. */
const RUNNABLE = sql`
  i.status = 'open'
  AND COALESCE((i.payload ->> 'awaitingApproval')::boolean, false) = false
  AND COALESCE((i.payload ->> 'awaitingRetry')::boolean, false) = false`;

/**
 * Not handed out while its run is paused. Not part of `RUNNABLE`: a call
 * already leased keeps its lease and finishes, as a step in flight does. The
 * run is read only when a group is paused: under load the run rows of the
 * calls being handed out are on the most contended pages.
 */
function notPaused(check: PauseCheck): SQL {
  if (check.in === 'sql') {
    return sql`NOT EXISTS (
      SELECT 1 FROM run_pause p
      WHERE p.tenant_id = i.tenant_id
        AND (p.group_key IS NULL OR p.group_key = (SELECT r.group_key FROM run r WHERE r.id = i.run_id))
    )`;
  }
  const tenants = check.pauses.flatMap((pause) => (pause.groupKey === null ? [sql`${pause.tenantId}`] : []));
  const groups = check.pauses.flatMap((pause) => (pause.groupKey === null ? [] : [sql`(${pause.tenantId}, ${pause.groupKey})`]));
  const parts = [
    ...(tenants.length > 0 ? [sql`i.tenant_id NOT IN (${sql.join(tenants, sql`, `)})`] : []),
    ...(groups.length > 0 ? [sql`NOT EXISTS (SELECT 1 FROM run r WHERE r.id = i.run_id AND (r.tenant_id, r.group_key) IN (${sql.join(groups, sql`, `)}))`] : []),
  ];
  return parts.length > 0 ? sql.join(parts, sql` AND `) : sql`true`;
}

/** The run's priority, then oldest: what `interrupt_handout_ready` is sorted by within a queue. */
const BY_PRIORITY = sql`i.handout_priority DESC, i.handout_ready_at`;

/**
 * Tool calls on queues, kept on their `tool_call` interrupts: the `handout_*`
 * columns say whether one is ready for a worker or leased to one, and until
 * when. A call closed any way at all is no longer open, so nothing here has
 * to be cleared when it is.
 *
 * What a lease or the sweep picks it locks `FOR NO KEY UPDATE`: an interrupt
 * other rows point at holds their key-share locks, which `FOR UPDATE` would
 * wait on or, skipping, take for every call locked.
 */
@Injectable()
export class PostgresToolHandOutStore implements ToolHandOutStore {
  constructor(@Inject(UNIT_OF_WORK) private readonly uow: UnitOfWork) {}

  async offer(entries: readonly HandOutEntry[]): Promise<void> {
    if (entries.length === 0) return;
    // The priority is the run's, read here so no caller has to carry it.
    await this.uow.queryable.execute(sql`
      UPDATE interrupt i
      SET handout_state = 'ready', handout_queue = x.queue, handout_ready_at = now(), handout_not_before = NULL, handout_lease_until = NULL,
          handout_priority = COALESCE((SELECT r.priority FROM run r WHERE r.id = i.run_id), 0)
      FROM jsonb_to_recordset(${JSON.stringify(entries.map((entry) => ({ id: entry.interruptId, queue: entry.queue })))}::jsonb) AS x(id text, queue text)
      WHERE i.id = x.id AND ${byIds('i', entries.map((entry) => entry.interruptId), InterruptId.runOf)} AND i.status = 'open'
    `);
  }

  async lease(request: { tenantId: string | null; queues: readonly string[]; tools: readonly string[] | null; max: number; leaseUntil: Date; now: Date; order: LeaseOrder; pauses: PauseCheck }): Promise<HandedOut[]> {
    if (request.queues.length === 0) return [];
    const tenant = request.tenantId === null ? sql`` : sql`AND i.tenant_id = ${request.tenantId}`;
    const tools = request.tools && request.tools.length > 0 ? sql`AND i.payload ->> 'toolName' IN (${sql.join(request.tools.map((tool) => sql`${tool}`), sql`, `)})` : sql``;
    const queues = sql.join(request.queues.map((queue) => sql`${queue}`), sql`, `);
    // Each queue's first `max` in the index's own order, then the best of
    // those: a lease reads `max` rows a queue, not every ready call on them.
    const order = sql`${request.order === 'listed' ? sql`q.listed, ` : sql``}p.handout_priority DESC, p.handout_ready_at`;
    return this.handOutPicked(
      sql`
        SELECT p.run_id, p.id, row_number() OVER (ORDER BY ${order}) AS n
        FROM unnest(ARRAY[${queues}]::text[]) WITH ORDINALITY AS q(queue, listed)
        CROSS JOIN LATERAL (
          SELECT i.run_id, i.id, i.handout_priority, i.handout_ready_at
          FROM interrupt i
          WHERE i.handout_queue = q.queue AND i.status = 'open' AND i.handout_state = 'ready'
            AND (i.handout_not_before IS NULL OR i.handout_not_before <= ${request.now.toISOString()}::timestamptz)
            ${tenant} ${tools} AND ${notPaused(request.pauses)} AND ${RUNNABLE}
          ORDER BY ${BY_PRIORITY}
          LIMIT ${request.max}
          FOR NO KEY UPDATE OF i SKIP LOCKED
        ) p
        ORDER BY ${order}
        LIMIT ${request.max}`,
      request.leaseUntil,
    );
  }

  async handOut(interruptIds: readonly string[], leaseUntil: Date, pauses: PauseCheck): Promise<HandedOut[]> {
    if (interruptIds.length === 0) return [];
    return this.handOutPicked(
      sql`
        SELECT p.run_id, p.id, row_number() OVER (ORDER BY p.handout_priority DESC, p.handout_ready_at) AS n
        FROM (
          SELECT i.run_id, i.id, i.handout_priority, i.handout_ready_at
          FROM interrupt i
          WHERE ${byIds('i', interruptIds, InterruptId.runOf)} AND i.handout_state = 'ready'
            AND ${notPaused(pauses)} AND ${RUNNABLE}
          FOR NO KEY UPDATE OF i SKIP LOCKED
        ) p`,
      leaseUntil,
    );
  }

  async renew(tenantId: string, interruptId: string, leaseUntil: Date, _now: Date): Promise<boolean> {
    const result = await this.uow.queryable.execute(sql`
      UPDATE interrupt i SET handout_lease_until = ${leaseUntil.toISOString()}::timestamptz
      WHERE ${byIds('i', [interruptId], InterruptId.runOf)} AND i.tenant_id = ${tenantId} AND i.handout_state = 'leased' AND ${RUNNABLE}
    `);
    return (result.rowCount ?? 0) > 0;
  }

  async resolved(interruptIds: readonly string[]): Promise<void> {
    if (interruptIds.length === 0) return;
    await this.uow.queryable.execute(sql`
      UPDATE interrupt SET handout_state = NULL, handout_lease_until = NULL
      WHERE ${byIds('interrupt', interruptIds, InterruptId.runOf)} AND handout_state IS NOT NULL
    `);
  }

  async withdraw(interruptIds: readonly string[]): Promise<string[]> {
    if (interruptIds.length === 0) return [];
    // 'waiting': on its queue's index but picked by no lease, as a call written behind an approval is.
    const result = await this.uow.queryable.execute<{ id: string }>(sql`
      UPDATE interrupt SET handout_state = 'waiting', handout_lease_until = NULL
      WHERE ${byIds('interrupt', interruptIds, InterruptId.runOf)} AND handout_state = 'ready' AND status = 'open'
      RETURNING id
    `);
    return result.rows.map((row) => row.id);
  }

  async requeue(interruptIds: readonly string[]): Promise<void> {
    if (interruptIds.length === 0) return;
    // Its place in the queue kept, and the hand-out that never arrived not counted.
    await this.uow.queryable.execute(sql`
      UPDATE interrupt SET handout_state = 'ready', handout_lease_until = NULL, handouts = GREATEST(handouts - 1, 0)
      WHERE ${byIds('interrupt', interruptIds, InterruptId.runOf)} AND handout_state = 'leased' AND status = 'open'
    `);
  }

  async defer(entries: readonly { interruptId: string; readyAt: Date }[]): Promise<void> {
    if (entries.length === 0) return;
    const rows = entries.map((entry) => ({ id: entry.interruptId, at: entry.readyAt.toISOString() }));
    await this.uow.queryable.execute(sql`
      UPDATE interrupt i SET handout_state = 'ready', handout_lease_until = NULL, handouts = GREATEST(i.handouts - 1, 0), handout_ready_at = x.at, handout_not_before = x.at
      FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS x(id text, at timestamptz)
      WHERE i.id = x.id AND ${byIds('i', entries.map((entry) => entry.interruptId), InterruptId.runOf)} AND i.handout_state = 'leased' AND i.status = 'open'
    `);
  }

  async takeLapsed(now: Date, limit: number): Promise<HandOutEntry[]> {
    // A locking CTE and a join, as in `handOutPicked`, for the same reason.
    // A call closed some other way (cancelled with its run, expired, denied)
    // is not open, so is not found here.
    const result = await this.uow.queryable.execute<EntryRow>(sql`
      WITH lapsed AS MATERIALIZED (
        SELECT i.run_id, i.id FROM interrupt i
        WHERE i.handout_state = 'leased' AND i.handout_lease_until <= ${now.toISOString()}::timestamptz AND ${RUNNABLE}
        ORDER BY i.handout_lease_until
        LIMIT ${limit}
        FOR NO KEY UPDATE OF i SKIP LOCKED
      )
      UPDATE interrupt i SET handout_state = 'ready', handout_ready_at = now(), handout_not_before = NULL, handout_lease_until = NULL
      FROM lapsed WHERE i.run_id = lapsed.run_id AND i.id = lapsed.id
      RETURNING i.id, i.tenant_id, i.handout_queue, i.payload ->> 'toolName' AS tool_name
    `);
    return result.rows.map((row) => ({ interruptId: row.id, tenantId: row.tenant_id, queue: row.handout_queue, toolName: row.tool_name }));
  }

  /** Leases the calls `picked` selects and locks, each with its place `n`, until `leaseUntil`, and reads them in that order. */
  private async handOutPicked(picked: SQL, leaseUntil: Date): Promise<HandedOut[]> {
    // Picked and locked once, in a CTE, then updated by join. As an `IN`
    // subquery under the UPDATE, a row changed meanwhile (a result closing
    // it) has the UPDATE recheck it by running the locking subquery again, a
    // scan of every open call each time; under load that spun for minutes.
    const result = await this.uow.queryable.execute<LeasedRow>(sql`
      WITH picked AS MATERIALIZED (${picked})
      UPDATE interrupt i SET handout_state = 'leased', handouts = i.handouts + 1, handout_lease_until = ${leaseUntil.toISOString()}::timestamptz
      FROM picked
      WHERE i.run_id = picked.run_id AND i.id = picked.id
      RETURNING i.handout_queue, i.handouts, i.handout_lease_until, to_jsonb(i) AS interrupt, picked.n
    `);
    // RETURNING keeps no order of its own.
    return result.rows
      .sort((a, b) => Number(a.n) - Number(b.n))
      .map((row) => ({ interrupt: interruptFromJson(row.interrupt), queue: row.handout_queue, handout: row.handouts, leaseUntil: new Date(row.handout_lease_until) }));
  }
}

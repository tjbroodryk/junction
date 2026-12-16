import { Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import type { UnitOfWork } from '../../../database/unit-of-work.js';
import { ownerKind } from '../../../limits/domain/resource-key.js';
import { LuaScript } from '../../../limits/infrastructure/redis/lua-script.js';
import { redisKeys } from '../../../redis-keys.js';
import type { RedisClient } from '../../../redis.module.js';
import type { ParkingWaiter, ResourceQueueStore, RunPauseStore, WaiterWindow } from '../../application/ports.js';
import type { QueueTags, Share, Waiter } from '../../domain/fair-queue.js';
import type { ResourceClaim } from '../../domain/resources.js';
import { pausedBy } from '../../domain/run.js';
import { PostgresResourceQueueStore } from '../postgres/postgres-resource-queue-store.js';
import {
  ACQUIRE,
  ADD,
  DUE_DRAINS,
  ENQUEUE,
  MARK_GRANTED,
  MOVE,
  NUDGE,
  PRUNE,
  RELEASE,
  REMOVE,
  RENEW,
  WINDOW,
} from './resource-queue-store.lua.js';

const scripts = {
  acquire: new LuaScript(ACQUIRE),
  add: new LuaScript(ADD),
  dueDrains: new LuaScript(DUE_DRAINS),
  enqueue: new LuaScript(ENQUEUE),
  markGranted: new LuaScript(MARK_GRANTED),
  move: new LuaScript(MOVE),
  nudge: new LuaScript(NUDGE),
  prune: new LuaScript(PRUNE),
  release: new LuaScript(RELEASE),
  remove: new LuaScript(REMOVE),
  renew: new LuaScript(RENEW),
  window: new LuaScript(WINDOW),
  info: new LuaScript(`return { redis.call('INFO', 'server'), redis.call('INFO', 'replication') }`),
};

/**
 * How long an entry may wait for its interrupt to open. A park writes the
 * entry first, so a drain can meet one whose interrupt is a moment from
 * committing; older than this, the park died between the two.
 */
export const PARK_GRACE_MS = 30_000;

/**
 * How often every open waiter is checked against the index even when Redis
 * looks unchanged: the backstop for an entry lost some way the identity
 * check cannot see, a bug of ours say.
 */
export const RECONCILE_BACKSTOP_MS = 5 * 60_000;

/** Ids checked against the index per round trip, and waiters put back per read. */
const RECONCILE_PAGE = 1_000;

interface ParkedRow extends Record<string, unknown> {
  id: string;
  run_id: string;
  root_run_id: string;
  tenant_id: string;
  frame_id: string | null;
  payload: { resourceKey: string; claims?: ResourceClaim[] };
  created_at: Date | string;
  priority: number;
  root_created_at: Date | string | null;
  first_granted_at: Date | string | null;
}

/** What the index keeps of a waiter; the rest is read from Postgres when a drain looks. */
interface Parked {
  runId: string;
  rootRunId: string;
  tenantId: string;
  frameId: string;
  claims: ResourceClaim[];
  priority: number;
  rootCreatedAt: number;
  parkedAt: number;
}

interface CheckRow extends Record<string, unknown> {
  id: string;
  status: string;
  frame_kind: string | null;
  frame_attempt: number | null;
  frame_status: string | null;
  cancel_requested: boolean;
  tenant_id: string;
  group_key: string | null;
}

/**
 * The fair queue in Redis (`resource-queue-store.lua.ts`): the queue state, the
 * fair tags, and an index of the waiters in each tenant's order, so neither
 * a step's "is anyone queued" nor the drain's window touches Postgres.
 *
 * The open `resource` interrupts stay the truth. The drain's window is
 * checked against them by id, a batch at a time: an entry whose interrupt
 * has closed leaves the index, one whose interrupt has not opened yet is
 * passed over until `PARK_GRACE_MS`, and the frame and cancel the drain
 * needs come with that read. Pauses are in Redis beside it (`RedisRunPauseStore`).
 */
export class RedisResourceQueueStore implements ResourceQueueStore {
  private readonly logger = new Logger(RedisResourceQueueStore.name);
  private readonly postgres: PostgresResourceQueueStore;

  constructor(
    private readonly redis: RedisClient,
    private readonly uow: UnitOfWork,
    private readonly prefix: string,
    private readonly pauses: RunPauseStore,
  ) {
    this.postgres = new PostgresResourceQueueStore(uow);
  }

  async addWaiter(waiter: ParkingWaiter): Promise<void> {
    const root = waiter.root ?? (await this.rootOf(waiter.rootRunId));
    const parked: Parked = {
      runId: waiter.runId,
      rootRunId: waiter.rootRunId,
      tenantId: waiter.tenantId,
      frameId: waiter.frameId,
      claims: waiter.claims,
      priority: waiter.priority,
      rootCreatedAt: root.createdAt.getTime(),
      parkedAt: waiter.parkedAt.getTime(),
    };
    await this.run(scripts.add, [
      waiter.interruptId,
      waiter.resourceKey,
      waiter.tenantId,
      waiter.rootRunId,
      waiter.priority,
      parked.rootCreatedAt,
      root.firstGrantedAt?.getTime() ?? '',
      parked.parkedAt,
      ownerKind(waiter.resourceKey),
      JSON.stringify(parked),
    ]);
  }

  async removeWaiters(interruptIds: readonly string[]): Promise<void> {
    if (interruptIds.length === 0) return;
    await this.run(scripts.remove, interruptIds);
  }

  async moveWaiter(interruptId: string, resourceKey: string): Promise<void> {
    await this.run(scripts.move, [interruptId, resourceKey, ownerKind(resourceKey)]);
  }

  async enqueue(resourceKey: string, drainAt: Date | null, now: Date): Promise<void> {
    await this.run(scripts.enqueue, [resourceKey, drainAt?.getTime() ?? '', now.getTime()]);
  }

  async nudge(resourceKey: string, now: Date): Promise<void> {
    await this.run(scripts.nudge, [resourceKey, now.getTime()]);
  }

  async acquireDrainLease(
    resourceKey: string,
    leasedBy: string,
    now: Date,
    leaseUntil: Date,
  ): Promise<QueueTags | null> {
    const reply = (await this.run(scripts.acquire, [
      resourceKey,
      leasedBy,
      now.getTime(),
      leaseUntil.getTime(),
    ])) as [string, string[]] | null;
    if (!reply) return null;
    const [virtualTime, flat] = reply;
    const fields = new Map<string, string>();
    for (let index = 0; index < flat.length; index += 2) fields.set(flat[index]!, flat[index + 1]!);
    const shares = new Map<string, Share>();
    for (const [field, value] of fields) {
      if (field.startsWith('w:')) continue;
      shares.set(field, {
        finishTag: Number(value),
        weight: Number(fields.get(`w:${field}`) ?? 1),
      });
    }
    return { virtualTime: Number(virtualTime), shares };
  }

  async renew(resourceKey: string, leasedBy: string, leaseUntil: Date): Promise<boolean> {
    return (await this.run(scripts.renew, [resourceKey, leasedBy, leaseUntil.getTime()])) === 1;
  }

  async release(
    resourceKey: string,
    leasedBy: string,
    tags: QueueTags,
    nextDrainAt: Date | null,
  ): Promise<{ drainRequested: boolean }> {
    const shares = Object.fromEntries(
      [...tags.shares].map(([tenantId, share]) => [tenantId, [share.finishTag, share.weight]]),
    );
    const released = await this.run(scripts.release, [
      resourceKey,
      leasedBy,
      tags.virtualTime,
      JSON.stringify(shares),
      nextDrainAt?.getTime() ?? '',
      Date.now(),
    ]);
    return { drainRequested: released === 2 };
  }

  async waiters(resourceKey: string, window: WaiterWindow): Promise<Waiter[]> {
    const flat = (await this.run(scripts.window, [
      resourceKey,
      window.perTenant,
      window.total,
    ])) as string[];
    if (flat.length === 0) return [];
    const entries: { id: string; parked: Parked; firstGranted: string }[] = [];
    for (let index = 0; index < flat.length; index += 3) {
      entries.push({
        id: flat[index]!,
        parked: JSON.parse(flat[index + 1]!) as Parked,
        firstGranted: flat[index + 2]!,
      });
    }

    const rows = await this.uow.queryable.execute<CheckRow>(sql`
      SELECT i.id, i.status, f.kind AS frame_kind, f.attempt AS frame_attempt, f.status AS frame_status,
             r.cancel_requested_at IS NOT NULL AS cancel_requested, r.tenant_id, r.group_key
      FROM interrupt i
      JOIN run r ON r.id = i.run_id
      LEFT JOIN frame f ON f.id = i.frame_id
      WHERE i.id IN (${sql.join(
        entries.map((entry) => sql`${entry.id}`),
        sql`, `,
      )})
    `);
    const found = new Map(rows.rows.map((row) => [row.id, row]));
    const isPaused = await this.pausedIn(rows.rows);
    const stale: string[] = [];
    // Out of the index until their tenant or group resumes, so the next window is cut without them.
    const paused: string[] = [];
    const out: Waiter[] = [];
    const now = Date.now();
    for (const { id, parked, firstGranted } of entries) {
      const row = found.get(id);
      if (!row) {
        // Its park may still be committing; past the grace it died first.
        if (now - parked.parkedAt > PARK_GRACE_MS) stale.push(id);
        continue;
      }
      if (row.status !== 'open') {
        stale.push(id);
        continue;
      }
      if (isPaused(row)) {
        paused.push(id);
        continue;
      }
      out.push({
        interruptId: id,
        runId: parked.runId,
        rootRunId: parked.rootRunId,
        tenantId: parked.tenantId,
        frameId: parked.frameId,
        claims: parked.claims,
        priority: parked.priority,
        rootFirstGrantedAt: firstGranted ? new Date(Number(firstGranted)) : null,
        rootCreatedAt: new Date(parked.rootCreatedAt),
        parkedAt: new Date(parked.parkedAt),
        frame:
          row.frame_kind !== null && row.frame_status !== null
            ? { kind: row.frame_kind, attempt: Number(row.frame_attempt), status: row.frame_status }
            : null,
        cancelRequested: row.cancel_requested,
      });
    }
    if (stale.length > 0) {
      this.logger.debug(
        `dropped ${stale.length} waiters on ${resourceKey} whose interrupts are closed or never opened`,
      );
      await this.removeWaiters(stale);
    }
    if (paused.length > 0) {
      // Cut again without them: what they held a place over may be runnable,
      // and a short window would read to the drain as nothing more to do.
      await this.removeWaiters(paused);
      return this.waiters(resourceKey, window);
    }
    return out.sort((a, b) => a.parkedAt.getTime() - b.parkedAt.getTime());
  }

  async keysWithWaiters(keys: readonly string[]): Promise<string[]> {
    if (keys.length === 0) return [];
    const counts = await this.redis.mget(keys.map((key) => this.key('count', key)));
    return keys.filter((_, index) => Number(counts[index] ?? 0) > 0);
  }

  async dueDrains(now: Date, limit: number): Promise<string[]> {
    return (await this.run(scripts.dueDrains, [now.getTime(), limit])) as string[];
  }

  async pruneIdle(idleBefore: Date, limit: number): Promise<number> {
    return (await this.run(scripts.prune, [idleBefore.getTime(), Date.now(), limit])) as number;
  }

  async markGranted(rootRunIds: readonly string[], at: Date): Promise<void> {
    if (rootRunIds.length === 0) return;
    // The advance reads the run's own stamp; the index orders by its copy.
    await this.postgres.markGranted(rootRunIds, at);
    await this.run(scripts.markGranted, [at.getTime(), ...rootRunIds]);
  }

  async depth(): Promise<{ tenant: number; platform: number }> {
    const [tenant, platform] = await this.redis.hmget(
      this.key('depth'),
      'tenant',
      'platform',
    );
    return {
      tenant: Math.max(0, Number(tenant ?? 0)),
      platform: Math.max(0, Number(platform ?? 0)),
    };
  }

  /**
   * Puts back what the index lost. Redis's own identity (its `run_id`,
   * which a restart changes, and `master_replid`, which a failover changes)
   * is kept beside the index; when the server no longer matches it, or it is
   * gone with everything else, every open waiter is checked at once. Every
   * `RECONCILE_BACKSTOP_MS` they are checked regardless. The sweep runs on
   * one pod at a time, so this does too.
   */
  async reconcile(now: Date): Promise<number> {
    const identity = await this.identity();
    const [epoch, checkedAt] = await this.redis.mget(this.key('epoch'), this.key('checked'));
    const changed = epoch !== identity;
    if (!changed && checkedAt && now.getTime() - Number(checkedAt) < RECONCILE_BACKSTOP_MS)
      return 0;
    const restored = await this.restore();
    await this.redis.mset(
      this.key('epoch'),
      identity,
      this.key('checked'),
      String(now.getTime()),
    );
    if (restored > 0 || (changed && epoch !== null)) {
      this.logger.warn(
        `${changed ? `Redis is not the server the index was kept on (${epoch ?? 'none'} → ${identity})` : 'periodic check'}: put back ${restored} waiters`,
      );
    }
    return restored;
  }

  private async identity(): Promise<string> {
    // From a script, so a cluster asks the shard holding the index rather than any node.
    const [info, replication] = (await this.run(scripts.info, [])) as [string, string];
    const field = (text: string, name: string) =>
      new RegExp(`^${name}:(\\S+)`, 'm').exec(text)?.[1] ?? '';
    return `${field(info, 'run_id')}:${field(replication, 'master_replid')}`;
  }

  async readmit(interruptIds: readonly string[]): Promise<void> {
    if (interruptIds.length === 0) return;
    await this.restore(interruptIds);
  }

  /**
   * Every open waiter the index lacks, of `only` when given, added as its
   * park would have added it. Not a paused run's: `waiters` dropped those on
   * purpose, and `readmit` puts them back when their tenant or group resumes.
   */
  private async restore(only?: readonly string[]): Promise<number> {
    const open = await this.uow.queryable.execute<{ id: string; tenant_id: string; group_key: string | null }>(sql`
      SELECT i.id, r.tenant_id, r.group_key FROM interrupt i JOIN run r ON r.id = i.run_id
      WHERE i.kind = 'resource' AND i.status = 'open'
      ${only ? sql`AND i.id IN (${sql.join(only.map((id) => sql`${id}`), sql`, `)})` : sql``}
    `);
    const isPaused = await this.pausedIn(open.rows);
    const unpaused = open.rows.filter((row) => !isPaused(row));
    let restored = 0;
    for (let start = 0; start < unpaused.length; start += RECONCILE_PAGE) {
      const ids = unpaused.slice(start, start + RECONCILE_PAGE).map((row) => row.id);
      const pipeline = this.redis.pipeline();
      for (const id of ids) pipeline.exists(this.key('waiter', id));
      const exists = (await pipeline.exec()) ?? [];
      const missing = ids.filter((_, index) => exists[index]?.[1] === 0);
      if (missing.length === 0) continue;

      const rows = await this.uow.queryable.execute<ParkedRow>(sql`
        SELECT i.id, i.run_id, i.root_run_id, i.tenant_id, i.frame_id, i.payload, i.created_at,
               r.priority, root.created_at AS root_created_at, root.first_granted_at
        FROM interrupt i
        JOIN run r ON r.id = i.run_id
        LEFT JOIN run root ON root.id = i.root_run_id
        WHERE i.id IN (${sql.join(
          missing.map((id) => sql`${id}`),
          sql`, `,
        )}) AND i.status = 'open'
      `);
      for (const row of rows.rows) {
        const parkedAt = new Date(row.created_at);
        await this.addWaiter({
          interruptId: row.id,
          resourceKey: row.payload.resourceKey,
          runId: row.run_id,
          rootRunId: row.root_run_id,
          tenantId: row.tenant_id,
          frameId: row.frame_id ?? '',
          claims: row.payload.claims ?? [],
          priority: row.priority,
          root: {
            createdAt: row.root_created_at ? new Date(row.root_created_at) : parkedAt,
            firstGrantedAt: row.first_granted_at ? new Date(row.first_granted_at) : null,
          },
          parkedAt,
        });
        restored += 1;
      }
    }
    return restored;
  }

  private key(thing: string, id?: string): string {
    return redisKeys(this.prefix).rq(thing, id);
  }

  /** Whether each run is paused, its tenants' pauses read once each. */
  private async pausedIn(runs: readonly { tenant_id: string }[]): Promise<(run: { tenant_id: string; group_key: string | null }) => boolean> {
    const tenants = [...new Set(runs.map((run) => run.tenant_id))];
    const pauses = new Map(await Promise.all(tenants.map(async (tenantId) => [tenantId, await this.pauses.list(tenantId)] as const)));
    return (run) => pausedBy(pauses.get(run.tenant_id) ?? [], run.group_key) !== null;
  }

  /** A child's root, for where its waiter sorts among its tenant's. */
  private async rootOf(
    rootRunId: string,
  ): Promise<{ createdAt: Date; firstGrantedAt: Date | null }> {
    const rows = await this.uow.queryable.execute<{
      created_at: Date | string;
      first_granted_at: Date | string | null;
    }>(sql`SELECT created_at, first_granted_at FROM run WHERE id = ${rootRunId}`);
    const row = rows.rows[0];
    if (!row) return { createdAt: new Date(), firstGrantedAt: null };
    return {
      createdAt: new Date(row.created_at),
      firstGrantedAt: row.first_granted_at ? new Date(row.first_granted_at) : null,
    };
  }

  private run(script: LuaScript, args: readonly (string | number)[]): Promise<unknown> {
    return script.run(this.redis, [redisKeys(this.prefix).state.slot], [this.prefix, ...args]);
  }
}

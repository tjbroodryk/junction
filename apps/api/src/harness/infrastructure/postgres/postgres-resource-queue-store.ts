import { Inject, Injectable } from '@nestjs/common';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { UNIT_OF_WORK, type UnitOfWork } from '../../../database/unit-of-work.js';
import { PLATFORM_OWNER } from '../../../limits/domain/resource-key.js';
import type { ResourceQueueStore, WaiterWindow } from '../../application/ports.js';
import type { ResourcePayload } from '../../application/resource-admission.js';
import type { QueueTags, Waiter } from '../../domain/fair-queue.js';
import { pausedRun } from './run-pause.sql.js';
import { resourceQueue, resourceShare, run } from './schema.js';

interface WaiterRow extends Record<string, unknown> {
  id: string;
  run_id: string;
  root_run_id: string;
  tenant_id: string;
  frame_id: string | null;
  payload: ResourcePayload;
  created_at: Date | string;
  priority: number;
  first_granted_at: Date | string | null;
  root_created_at: Date | string | null;
  frame_kind: string | null;
  frame_attempt: number | null;
  frame_status: string | null;
  cancel_requested: boolean;
}

/**
 * `resource_queue` and `resource_share`, with the waiters read off the open
 * `resource` interrupts through `interrupt_resource_waiting` and, per
 * tenant, `interrupt_resource_waiting_tenant`.
 *
 * The drain lease is a conditional update rather than a held row lock: a
 * drain makes gate calls and wakes between reading and writing the tags, and
 * a transaction open across all of that would pin a connection per key.
 */
@Injectable()
export class PostgresResourceQueueStore implements ResourceQueueStore {
  constructor(@Inject(UNIT_OF_WORK) private readonly uow: UnitOfWork) {}

  // The waiters are read off the interrupts themselves: nothing to keep.
  async addWaiter(): Promise<void> {}
  async removeWaiters(): Promise<void> {}
  async moveWaiter(): Promise<void> {}

  async enqueue(resourceKey: string, drainAt: Date | null, now: Date): Promise<void> {
    await this.uow.queryable.execute(sql`
      INSERT INTO resource_queue (resource_key, next_drain_at)
      VALUES (${resourceKey}, ${drainAt})
      ON CONFLICT (resource_key) DO UPDATE SET
        next_drain_at = CASE
          WHEN EXCLUDED.next_drain_at IS NULL THEN resource_queue.next_drain_at
          WHEN resource_queue.next_drain_at IS NULL THEN EXCLUDED.next_drain_at
          ELSE LEAST(resource_queue.next_drain_at, EXCLUDED.next_drain_at)
        END,
        drain_requested = resource_queue.drain_requested
          OR (resource_queue.lease_until IS NOT NULL AND resource_queue.lease_until > ${now}),
        updated_at = now()
    `);
  }

  async nudge(resourceKey: string, now: Date): Promise<void> {
    // A row the WHERE turns away is not locked, so the common case, no drain
    // mid-pass or one already asked, reads the row and writes nothing.
    await this.uow.queryable.execute(sql`
      UPDATE resource_queue SET drain_requested = true
      WHERE resource_key = ${resourceKey} AND NOT drain_requested AND lease_until > ${now}
    `);
  }

  async acquireDrainLease(resourceKey: string, leasedBy: string, now: Date, leaseUntil: Date): Promise<QueueTags | null> {
    await this.uow.queryable.insert(resourceQueue).values({ resourceKey }).onConflictDoNothing();
    const [leased] = await this.uow.queryable
      .update(resourceQueue)
      .set({ leasedBy, leaseUntil, drainRequested: false, updatedAt: sql`now()` })
      .where(
        and(
          eq(resourceQueue.resourceKey, resourceKey),
          sql`(${resourceQueue.leaseUntil} IS NULL OR ${resourceQueue.leaseUntil} <= ${now} OR ${resourceQueue.leasedBy} = ${leasedBy})`,
        ),
      )
      .returning({ virtualTime: resourceQueue.virtualTime });
    if (!leased) {
      await this.uow.queryable.update(resourceQueue).set({ drainRequested: true }).where(eq(resourceQueue.resourceKey, resourceKey));
      return null;
    }
    const shares = await this.uow.queryable.select().from(resourceShare).where(eq(resourceShare.resourceKey, resourceKey));
    return {
      virtualTime: leased.virtualTime,
      shares: new Map(shares.map((share) => [share.tenantId, { finishTag: share.finishTag, weight: share.weight }])),
    };
  }

  async renew(resourceKey: string, leasedBy: string, leaseUntil: Date): Promise<boolean> {
    const renewed = await this.uow.queryable
      .update(resourceQueue)
      .set({ leaseUntil })
      .where(and(eq(resourceQueue.resourceKey, resourceKey), eq(resourceQueue.leasedBy, leasedBy)))
      .returning({ resourceKey: resourceQueue.resourceKey });
    return renewed.length > 0;
  }

  async release(resourceKey: string, leasedBy: string, tags: QueueTags, nextDrainAt: Date | null): Promise<{ drainRequested: boolean }> {
    return this.uow.run(async () => {
      // Read under the lock, then write, as two statements: a FOR UPDATE CTE
      // inside the UPDATE would follow the row to the version that statement
      // writes, and read back its own `false`.
      const [row] = await this.uow.queryable
        .select({ drainRequested: resourceQueue.drainRequested })
        .from(resourceQueue)
        .where(and(eq(resourceQueue.resourceKey, resourceKey), eq(resourceQueue.leasedBy, leasedBy)))
        .for('update');
      // Lost the lease to another drain; its tags win.
      if (!row) return { drainRequested: false };
      await this.uow.queryable
        .update(resourceQueue)
        .set({
          virtualTime: tags.virtualTime,
          nextDrainAt,
          leasedBy: null,
          leaseUntil: null,
          drainRequested: false,
          updatedAt: sql`now()`,
        })
        .where(eq(resourceQueue.resourceKey, resourceKey));
      if (tags.shares.size > 0) {
        await this.uow.queryable
          .insert(resourceShare)
          .values([...tags.shares].map(([tenantId, share]) => ({ resourceKey, tenantId, finishTag: share.finishTag, weight: share.weight })))
          .onConflictDoUpdate({
            target: [resourceShare.resourceKey, resourceShare.tenantId],
            set: { finishTag: sql`EXCLUDED.finish_tag` },
          });
      }
      return { drainRequested: row.drainRequested };
    });
  }

  async waiters(resourceKey: string, window: WaiterWindow): Promise<Waiter[]> {
    // Per tenant, the ORDER BY is `compareWithinTenant`. It sorts on the runs,
    // so the index only finds a tenant's rows and each tenant's backlog is
    // sorted whole; ordering by `created_at` alone would let a high-priority
    // step sit behind its own tenant's backfill, outside the window.
    const result = await this.uow.queryable.execute<WaiterRow>(sql`
      WITH tenants AS (
        SELECT DISTINCT i.tenant_id FROM interrupt i
        WHERE i.kind = 'resource' AND i.status = 'open' AND i.payload ->> 'resourceKey' = ${resourceKey}
      ),
      cut AS (
        SELECT w.* FROM tenants t
        LEFT JOIN resource_share s ON s.resource_key = ${resourceKey} AND s.tenant_id = t.tenant_id
        CROSS JOIN LATERAL (
          SELECT i.id, i.run_id, i.root_run_id, i.tenant_id, i.frame_id, i.payload, i.created_at,
                 r.priority, root.first_granted_at, root.created_at AS root_created_at,
                 row_number() OVER (
                   ORDER BY r.priority DESC, root.first_granted_at NULLS LAST,
                            COALESCE(root.created_at, i.created_at), i.created_at
                 ) AS rank
          FROM interrupt i
          JOIN run r ON r.id = i.run_id
          LEFT JOIN run root ON root.id = i.root_run_id
          WHERE i.kind = 'resource' AND i.status = 'open' AND i.payload ->> 'resourceKey' = ${resourceKey}
            AND i.tenant_id = t.tenant_id AND NOT ${pausedRun('r')}
          ORDER BY rank
          LIMIT ${window.perTenant}
        ) w
        ORDER BY w.rank, s.finish_tag NULLS FIRST, t.tenant_id
        LIMIT ${window.total}
      )
      -- The frame and the cancel for what made the cut only, so the drain needs no lookup per waiter.
      SELECT c.*, f.kind AS frame_kind, f.attempt AS frame_attempt, f.status AS frame_status,
             r.cancel_requested_at IS NOT NULL AS cancel_requested
      FROM cut c
      JOIN run r ON r.id = c.run_id
      LEFT JOIN frame f ON f.run_id = c.run_id AND f.id = c.frame_id
      ORDER BY c.created_at
    `);
    return result.rows.map((row) => ({
      interruptId: row.id,
      runId: row.run_id,
      rootRunId: row.root_run_id,
      tenantId: row.tenant_id,
      frameId: row.frame_id ?? '',
      claims: row.payload.claims ?? [],
      priority: row.priority,
      rootFirstGrantedAt: row.first_granted_at ? new Date(row.first_granted_at) : null,
      rootCreatedAt: new Date(row.root_created_at ?? row.created_at),
      parkedAt: new Date(row.created_at),
      frame: row.frame_kind !== null && row.frame_status !== null ? { kind: row.frame_kind, attempt: Number(row.frame_attempt), status: row.frame_status } : null,
      cancelRequested: row.cancel_requested,
    }));
  }

  async keysWithWaiters(keys: readonly string[]): Promise<string[]> {
    if (keys.length === 0) return [];
    // A probe per key that stops at the first waiter, rather than every
    // waiter on the key read and made distinct: asked on every step's
    // admission, while the queue it asks about may be thousands deep.
    const result = await this.uow.queryable.execute<{ key: string }>(sql`
      SELECT k.key FROM (VALUES ${sql.join(
        keys.map((key) => sql`(${key})`),
        sql`, `,
      )}) AS k(key)
      WHERE EXISTS (
        SELECT 1 FROM interrupt i
        WHERE i.payload ->> 'resourceKey' = k.key AND i.kind = 'resource' AND i.status = 'open'
      )
    `);
    const found = new Set(result.rows.map((row) => row.key));
    return keys.filter((key) => found.has(key));
  }

  async dueDrains(now: Date, limit: number): Promise<string[]> {
    // Two indexed halves rather than a probe per queue row: keys with a drain
    // booked and due (`resource_queue_due`), and keys with no drain booked
    // that someone is waiting on, found from the waiters themselves (the
    // partial index on open resource interrupts), so its cost is the waiters,
    // not every key there has ever been.
    const result = await this.uow.queryable.execute<{ resource_key: string }>(sql`
      (
        SELECT q.resource_key FROM resource_queue q
        WHERE q.next_drain_at <= ${now} AND (q.lease_until IS NULL OR q.lease_until <= ${now})
        ORDER BY q.next_drain_at
        LIMIT ${limit}
      )
      UNION
      (
        SELECT q.resource_key
        FROM (
          SELECT DISTINCT i.payload ->> 'resourceKey' AS resource_key FROM interrupt i
          WHERE i.kind = 'resource' AND i.status = 'open'
        ) waited
        JOIN resource_queue q ON q.resource_key = waited.resource_key
        WHERE q.next_drain_at IS NULL AND (q.lease_until IS NULL OR q.lease_until <= ${now})
        LIMIT ${limit}
      )
      LIMIT ${limit}
    `);
    return result.rows.map((row) => row.resource_key);
  }

  async pruneIdle(idleBefore: Date, limit: number): Promise<number> {
    // A park in flight refreshes `updated_at` before it opens its interrupt,
    // so its row is never this old; the re-check under the row lock sees that.
    const result = await this.uow.queryable.execute(sql`
      DELETE FROM resource_queue WHERE resource_key IN (
        SELECT q.resource_key FROM resource_queue q
        WHERE q.updated_at < ${idleBefore.toISOString()}::timestamptz
          AND q.next_drain_at IS NULL AND NOT q.drain_requested
          AND (q.lease_until IS NULL OR q.lease_until < now())
          AND NOT EXISTS (
            SELECT 1 FROM interrupt i
            WHERE i.kind = 'resource' AND i.status = 'open' AND i.payload ->> 'resourceKey' = q.resource_key
          )
        ORDER BY q.updated_at
        LIMIT ${limit}
      )
      AND updated_at < ${idleBefore.toISOString()}::timestamptz
    `);
    return result.rowCount ?? 0;
  }

  async depth(): Promise<{ tenant: number; platform: number }> {
    const result = await this.uow.queryable.execute<{ platform: boolean; waiters: string }>(sql`
      SELECT split_part(payload ->> 'resourceKey', '::', 1) = ${PLATFORM_OWNER} AS platform, count(*)::text AS waiters
      FROM interrupt
      WHERE kind = 'resource' AND status = 'open'
      GROUP BY 1
    `);
    const depth = { tenant: 0, platform: 0 };
    for (const row of result.rows) depth[row.platform ? 'platform' : 'tenant'] = Number(row.waiters);
    return depth;
  }

  async markGranted(rootRunIds: readonly string[], at: Date): Promise<void> {
    if (rootRunIds.length === 0) return;
    await this.uow.queryable
      .update(run)
      .set({ firstGrantedAt: at })
      .where(and(inArray(run.id, [...rootRunIds]), isNull(run.firstGrantedAt)));
  }
}

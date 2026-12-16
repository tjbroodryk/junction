import { Inject, Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { and, asc, eq, isNull, lt, or, sql } from 'drizzle-orm';
import pg from 'pg';
import { DATABASE, DATABASE_URL, type Database } from '../../../database/database.module.js';
import type { ScheduledWake, WakeStore } from '../../application/wake-dispatcher.js';
import type { WakeTarget } from '../../domain/wake.js';
import { scheduledWake } from './schema.js';

/** The channel a new wake is announced on, so a sleeping dispatcher re-arms. */
const CHANNEL = 'junction_wake';

@Injectable()
export class PostgresWakeStore implements WakeStore, OnModuleDestroy {
  private readonly logger = new Logger(PostgresWakeStore.name);
  private listener: Promise<pg.Client | null> | null = null;
  private readonly waiting = new Set<() => void>();

  constructor(
    @Inject(DATABASE) private readonly db: Database,
    @Inject(DATABASE_URL) private readonly url: string,
  ) {}

  async add(wake: { target: WakeTarget; dueAt: Date; dedupeKey: string | null }): Promise<ScheduledWake | null> {
    const [row] = await this.db
      .insert(scheduledWake)
      .values({ ...columnsOf(wake.target), dueAt: wake.dueAt, dedupeKey: wake.dedupeKey })
      .onConflictDoNothing()
      .returning();
    if (!row) return null;
    await this.announce();
    return toWake(row);
  }

  /** Tells sleeping dispatchers, on every pod, that a wake was added. */
  protected async announce(): Promise<void> {
    await this.db.execute(sql`SELECT pg_notify(${CHANNEL}, '')`);
  }

  async acquireLease(id: string, leaseMs: number): Promise<boolean> {
    const rows = await this.db
      .update(scheduledWake)
      .set({ leaseUntil: sql`now() + ${`${leaseMs} milliseconds`}::interval`, attempts: sql`${scheduledWake.attempts} + 1` })
      .where(and(eq(scheduledWake.id, Number(id)), or(isNull(scheduledWake.leaseUntil), lt(scheduledWake.leaseUntil, sql`now()`))))
      .returning({ id: scheduledWake.id });
    return rows.length > 0;
  }

  async takeDue(now: Date, limit: number, leaseMs: number): Promise<ScheduledWake[]> {
    // SKIP LOCKED: two dispatchers taking at once take different wakes.
    // Locked in a CTE and updated by join, so the locking query runs once;
    // see `PostgresToolHandOutStore.handOutPicked`.
    const result = await this.db.execute<typeof scheduledWake.$inferSelect & Record<string, unknown>>(sql`
      WITH picked AS MATERIALIZED (
        SELECT id FROM scheduled_wake
        WHERE due_at <= ${now} AND (lease_until IS NULL OR lease_until < now())
        ORDER BY due_at
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
      )
      UPDATE scheduled_wake w SET lease_until = now() + ${`${leaseMs} milliseconds`}::interval, attempts = w.attempts + 1
      FROM picked WHERE w.id = picked.id
      RETURNING w.id, w.kind, w.target, w.due_at AS "dueAt", w.dedupe_key AS "dedupeKey", w.attempts`);
    // RETURNING keeps no order; the subquery's is gone by here.
    return result.rows.map((row) => toWake({ ...row, dueAt: new Date(row.dueAt as unknown as string) })).sort((a, b) => a.dueAt.getTime() - b.dueAt.getTime());
  }

  async sent(id: string): Promise<void> {
    await this.db.delete(scheduledWake).where(eq(scheduledWake.id, Number(id)));
  }

  async release(id: string, dueAt: Date): Promise<void> {
    await this.db.update(scheduledWake).set({ leaseUntil: null, dueAt }).where(eq(scheduledWake.id, Number(id)));
  }

  async nextDue(): Promise<Date | null> {
    const [row] = await this.db
      .select({ dueAt: scheduledWake.dueAt })
      .from(scheduledWake)
      .where(or(isNull(scheduledWake.leaseUntil), lt(scheduledWake.leaseUntil, sql`now()`)))
      .orderBy(asc(scheduledWake.dueAt))
      .limit(1);
    return row?.dueAt ?? null;
  }

  async nextFor(target: WakeTarget): Promise<ScheduledWake | null> {
    const columns = columnsOf(target);
    const [row] = await this.db
      .select()
      .from(scheduledWake)
      .where(and(eq(scheduledWake.kind, columns.kind), eq(scheduledWake.target, columns.target)))
      .orderBy(asc(scheduledWake.dueAt))
      .limit(1);
    return row ? toWake(row) : null;
  }

  async waitForChange(ms: number, signal?: AbortSignal): Promise<void> {
    await this.listen();
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.waiting.delete(done);
        signal?.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.waiting.add(done);
      signal?.addEventListener('abort', done, { once: true });
    });
  }

  async onModuleDestroy(): Promise<void> {
    const client = await this.listener?.catch(() => null);
    this.listener = null;
    await client?.end().catch(() => undefined);
  }

  /** One connection of its own for `LISTEN`, opened when a dispatcher first waits. Without it, waits are timed only. */
  private listen(): Promise<pg.Client | null> {
    this.listener ??= (async () => {
      try {
        const client = new pg.Client({ connectionString: this.url, application_name: 'junction wakes' });
        client.on('error', (error) => this.logger.warn(`wake listener error: ${String(error)}`));
        client.on('notification', () => {
          for (const wake of [...this.waiting]) wake();
        });
        client.on('end', () => {
          this.listener = null;
        });
        await client.connect();
        await client.query(`LISTEN ${CHANNEL}`);
        return client;
      } catch (error) {
        this.logger.warn(`could not LISTEN for wakes; dispatching on a timer: ${String(error)}`);
        this.listener = null;
        return null;
      }
    })();
    return this.listener;
  }
}

function columnsOf(target: WakeTarget): { kind: string; target: string } {
  return target.kind === 'advance' ? { kind: 'advance', target: target.runId } : { kind: 'drain', target: target.resourceKey };
}

function toWake(row: { id: number | string; kind: string; target: string; dueAt: Date; dedupeKey: string | null; attempts: number }): ScheduledWake {
  return {
    id: String(row.id),
    target: row.kind === 'drain' ? { kind: 'drain', resourceKey: row.target } : { kind: 'advance', runId: row.target },
    dueAt: row.dueAt,
    dedupeKey: row.dedupeKey,
    attempts: Number(row.attempts),
  };
}

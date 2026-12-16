import { sql } from 'drizzle-orm';
import type { Database } from '../../../database/database.module.js';
import { busEvent, topicRegex, type BusEvent, type NewBusEvent } from '../../domain/bus-event.js';
import type { AddressedSignals } from '../../application/event-bus.js';
import { insertAndFanOut, PostgresEventBus, type PostgresEventBusOptions } from './postgres-event-bus.js';

export interface PolledEventBusOptions extends PostgresEventBusOptions {
  /** How soon the next poll is after one that found something. */
  minPollMs?: number;
  /** How far polls back off while nothing arrives. */
  maxPollMs?: number;
}

/**
 * How long a gap in `seq` is looked for again. A `seq` is taken when a row is
 * inserted and seen when it commits, so a poll can see 7 before 6; 6 is kept
 * as a gap and asked for by number until it shows or this passes. Most gaps
 * never fill: a conflicting insert or a rollback spends a `seq` for good.
 *
 * shortcut: a publish whose commit takes longer than this after its insert
 * loses its broadcasts and signals (the groups still lease it on their own
 * poll); upgrade to a cursor on `pg_snapshot_xmin` if that is ever seen.
 */
const GAP_MS = 2_000;
/** More gaps than this and the oldest are given up on: a poll's `ANY` list stays small. */
const MAX_GAPS = 2_000;
const SIGNAL_RETENTION = '1 minute';
const PRUNE_SIGNALS_EVERY_MS = 10_000;

type Source = 'event' | 'signal';

interface PolledRow extends Record<string, unknown> {
  source: Source;
  seq: string;
  type: string;
  /** Null for what no subscription here wants: a signal for another pod, an event no broadcast hears. Its `seq` still moves the cursor. */
  body: (BusEvent & { occurredAt: string }) | null;
}

/** Where a pod has read a table to: the highest `seq` seen, and the lower ones not yet seen, with when each was found missing. */
class Cursor {
  last = 0;
  readonly gaps = new Map<number, number>();

  /** The predicate on `seq` that reads what is new and what was missing. */
  where(): ReturnType<typeof sql> {
    if (this.gaps.size === 0) {
      return sql`seq > ${this.last}`;
    }
    return sql`(seq > ${this.last} OR seq = ANY(${`{${[...this.gaps.keys()].join(',')}}`}::bigint[]))`;
  }

  /** True when `seq` is one this cursor had not yet seen. */
  take(seq: number, now: number): boolean {
    if (seq > this.last) {
      // A jump wider than the gap list can hold is a burst of spent seqs (conflicts, rollbacks), not of slow commits.
      for (let missing = Math.max(this.last + 1, seq - MAX_GAPS); missing < seq; missing += 1) {
        this.gaps.set(missing, now);
      }
      this.last = seq;
      return true;
    }
    return this.gaps.delete(seq);
  }

  expire(now: number): void {
    for (const [seq, since] of this.gaps) {
      if (now - since > GAP_MS || this.gaps.size > MAX_GAPS) {
        this.gaps.delete(seq);
      }
    }
  }
}

/**
 * The Postgres bus with no LISTEN, for a database reached through a
 * transaction-mode pooler, where a session is nobody's for long and a
 * LISTEN pins one (RDS Proxy) or hears nothing (PgBouncer).
 *
 * Publishes are the same rows in the same tables, without the NOTIFYs.
 * Each pod polls the log once per tick, on any pooled connection, for the
 * events and signals that arrived since its last poll: new events kick the
 * groups that match them, which lease from `event_delivery` as before, and
 * go to this pod's broadcast subscriptions. Signals, which the NOTIFY bus
 * never stores, go in `bus_signal` for a minute.
 *
 * Polls come every `minPollMs` while something arrives and back off to
 * `maxPollMs` while nothing does; a publish or signal from this pod polls at
 * once. So another pod hears of an event within `maxPollMs` at worst, and
 * within `minPollMs` while the bus is busy. The cost is a query per pod per
 * tick, idle or not.
 */
export class PolledEventBus extends PostgresEventBus {
  private readonly minPollMs: number;
  private readonly maxPollMs: number;
  private delayMs: number;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private polling: Promise<void> | null = null;
  private again = false;
  private stopped = true;
  private cursors: Record<Source, Cursor> | null = null;
  private prunedAt = 0;

  constructor(db: Database, options: PolledEventBusOptions = {}) {
    // No connection of its own: `listen` is the poll, on the pool.
    super(db, '', options);
    this.minPollMs = options.minPollMs ?? 100;
    this.maxPollMs = options.maxPollMs ?? 1_000;
    this.delayMs = this.minPollMs;
  }

  override async publish(events: NewBusEvent[]): Promise<void> {
    await super.publish(events);
    this.pollNow();
  }

  protected override publishStatement(batch: BusEvent[]) {
    return sql`${insertAndFanOut(batch)} SELECT count(*) FROM fanned`;
  }

  override async signal(events: NewBusEvent[]): Promise<void> {
    await this.store(events.map((input) => ({ podId: '', event: busEvent(input) })));
  }

  override async signalTo(batches: AddressedSignals[]): Promise<void> {
    await this.store(batches.flatMap(({ podId, events }) => events.map((input) => ({ podId, event: busEvent(input) }))));
  }

  override async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
    }
    this.timer = null;
    await this.polling;
    await super.stop();
  }

  /** In place of LISTEN: from now on, poll. */
  protected override async listen(): Promise<void> {
    this.stopped = false;
    const { rows } = await this.db.execute<{ event: string; signal: string }>(
      sql`SELECT (SELECT coalesce(max(seq), 0) FROM event) AS event, (SELECT coalesce(max(seq), 0) FROM bus_signal) AS signal`,
    );
    const event = new Cursor();
    const signal = new Cursor();
    event.last = Number(rows[0]?.event ?? 0);
    signal.last = Number(rows[0]?.signal ?? 0);
    this.cursors = { event, signal };
    this.schedule(0);
  }

  private async store(signals: { podId: string; event: BusEvent }[]): Promise<void> {
    if (signals.length === 0) {
      return;
    }
    const rows = JSON.stringify(signals.map(({ podId, event }) => ({ pod_id: podId, event })));
    await this.db.execute(sql`
      INSERT INTO bus_signal (pod_id, event)
      SELECT pod_id, event FROM jsonb_to_recordset(${rows}::jsonb) AS s(pod_id text, event jsonb)
    `);
    this.pollNow();
  }

  /** What this pod just sent is worth hearing now rather than a backed-off tick from now. */
  private pollNow(): void {
    this.delayMs = this.minPollMs;
    if (this.polling) {
      this.again = true;
      return;
    }
    this.schedule(0);
  }

  private schedule(ms: number): void {
    if (this.stopped) {
      return;
    }
    if (this.timer) {
      clearTimeout(this.timer);
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      this.polling = this.poll().finally(() => {
        this.polling = null;
        if (this.again) {
          this.again = false;
          this.schedule(0);
          return;
        }
        this.schedule(this.delayMs);
      });
    }, ms);
  }

  private async poll(): Promise<void> {
    const cursors = this.cursors;
    if (!cursors) {
      return;
    }
    try {
      const fresh = await this.read(cursors);
      this.delayMs = fresh > 0 ? this.minPollMs : Math.min(this.delayMs * 2, this.maxPollMs);
      if (Date.now() - this.prunedAt > PRUNE_SIGNALS_EVERY_MS) {
        this.prunedAt = Date.now();
        await this.db.execute(sql`DELETE FROM bus_signal WHERE created_at < now() - ${SIGNAL_RETENTION}::interval`);
      }
    } catch (error) {
      this.delayMs = this.maxPollMs;
      this.logger.warn(`event poll failed: ${String(error)}`);
    }
  }

  /** Handles what arrived past each cursor, in `seq` order; returns how many rows were new. */
  private async read(cursors: Record<Source, Cursor>): Promise<number> {
    const topics = this.broadcast.publishTopics();
    // Bodies only for what a broadcast here hears; a group needs no more than the type to be kicked.
    const heard = topics.length > 0 ? sql`('.' || type) ~ ${topicRegex(topics)}` : sql`false`;
    const { rows } = await this.db.execute<PolledRow>(sql`
      SELECT 'event' AS source, seq, type,
        CASE WHEN ${heard} THEN jsonb_build_object('id', id, 'type', type, 'tenantId', tenant_id, 'key', key, 'payload', payload, 'occurredAt', occurred_at) END AS body
      FROM event WHERE ${cursors.event.where()}
      UNION ALL
      SELECT 'signal', seq, event->>'type', CASE WHEN pod_id IN ('', ${this.podId}) THEN event END
      FROM bus_signal WHERE ${cursors.signal.where()}
      ORDER BY source, seq
    `);
    const now = Date.now();
    let fresh = 0;
    const kicked = new Set<string>();
    for (const row of rows) {
      if (!cursors[row.source].take(Number(row.seq), now)) {
        continue;
      }
      fresh += 1;
      if (row.source === 'event') {
        for (const [name, consumer] of this.groups) {
          if (!kicked.has(name) && consumer.matches(row.type)) {
            kicked.add(name);
            consumer.kick();
          }
        }
      }
      if (!row.body) {
        continue;
      }
      const event: BusEvent = { ...row.body, occurredAt: new Date(row.body.occurredAt) };
      switch (row.source) {
        case 'event':
          await this.broadcast.deliver(event, 'publish');
          break;
        case 'signal':
          await this.broadcast.deliver(event, 'signal');
          break;
      }
    }
    cursors.event.expire(now);
    cursors.signal.expire(now);
    return fresh;
  }
}

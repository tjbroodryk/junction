import { Logger } from '@nestjs/common';
import { type SQL, sql } from 'drizzle-orm';
import pg from 'pg';
import type { Database } from '../../../database/database.module.js';
import { newPodId } from '../../../kernel/index.js';
import { busEvent, retryDelayMs, topicMatcher, topicRegex, type BusEvent, type NewBusEvent } from '../../domain/bus-event.js';
import {
  DEFAULT_CONCURRENCY,
  DEFAULT_MAX_ATTEMPTS,
  LocalBroadcast,
  type AddressedSignals,
  type EventBus,
  type Subscription,
} from '../../application/event-bus.js';

/** Carries `seq:type,seq:type` for every published batch: what the groups lease from the log. */
const EVENTS_CHANNEL = 'junction_event';
/**
 * Carries the same events, `[PublishedEntry, …]`, for broadcast listeners,
 * so no pod reads back what it was just told. One too big to fit goes as a
 * reference, and only those are read from the log.
 */
const PUBLISHED_CHANNEL = 'junction_event_body';

/** An event on `PUBLISHED_CHANNEL`: whole, or, too big for a notification, by id. */
type PublishedEntry = { kind: 'event'; event: BusEvent & { occurredAt: string } } | { kind: 'ref'; id: string; type: string };
/** Carries one whole signal as JSON. Never stored. */
const SIGNALS_CHANNEL = 'junction_signal';
/** Carries `[[podId, signal], …]`: signals each meant for one pod. */
const ADDRESSED_CHANNEL = 'junction_signal_to';
/** Keeps a batch's notify payload well under Postgres' 8000-byte ceiling. */
const PUBLISH_BATCH = 100;
const NOTIFY_MAX_BYTES = 7_900;

export interface PostgresEventBusOptions {
  /** How often a group looks for work nobody told it about. The safety net under NOTIFY. */
  pollMs?: number;
  /** How long a leased delivery is ours before another pod may take it. */
  leaseMs?: number;
  /** How long a fully delivered event stays in the log. */
  retentionMs?: number;
  /** How long a dead letter is kept after it was given up on, for someone to look at. */
  deadRetentionMs?: number;
  pruneEveryMs?: number;
  /** `POD_ID`; a fresh one when not given. */
  podId?: string;
}

export interface LeasedRow extends Record<string, unknown> {
  seq: string;
  id: string;
  type: string;
  tenant_id: string;
  key: string | null;
  payload: Record<string, unknown>;
  occurred_at: Date;
  attempts: number;
}

/**
 * The bus on the database the service already has.
 *
 * A publish is one statement: insert the events, fan each out to a
 * `event_delivery` row per matching group, and `pg_notify` the batch. Groups
 * lease their rows with `FOR UPDATE SKIP LOCKED`, so any number of pods
 * running the same subscription split the work without coordinating, and a
 * pod that dies mid-handler lets its lease lapse and another
 * one picks the event up. NOTIFY is the fast path and a poll the guarantee;
 * a listener connection that drops costs latency, not deliveries.
 *
 * Broadcast rides the same NOTIFY: every pod's listener reads the announced
 * rows and hands them to its local broadcast subscriptions. Signals skip the
 * table and travel inside the notification.
 */
export class PostgresEventBus implements EventBus {
  readonly podId: string;
  protected readonly logger = new Logger(this.constructor.name);
  protected readonly broadcast = new LocalBroadcast();
  protected readonly groups = new Map<string, GroupConsumer>();
  private readonly options: Required<Omit<PostgresEventBusOptions, 'podId'>>;
  private listener: pg.Client | null = null;
  private reconnectDelayMs = 1_000;
  private listenedBefore = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pruneTimer: ReturnType<typeof setInterval> | null = null;
  private started = false;

  constructor(
    protected readonly db: Database,
    private readonly connectionString: string,
    options: PostgresEventBusOptions = {},
  ) {
    this.options = {
      pollMs: options.pollMs ?? 2_000,
      leaseMs: options.leaseMs ?? 60_000,
      retentionMs: options.retentionMs ?? 24 * 60 * 60_000,
      deadRetentionMs: options.deadRetentionMs ?? 7 * 24 * 60 * 60_000,
      pruneEveryMs: options.pruneEveryMs ?? 5 * 60_000,
    };
    this.podId = options.podId ?? newPodId();
  }

  subscribe(subscription: Subscription): void {
    if (subscription.delivery === 'broadcast') {
      this.broadcast.add(subscription);
      return;
    }
    if (this.groups.has(subscription.name)) {
      // One consumer per name per pod; more pods is how a group scales out.
      throw new Error(`Subscription ${subscription.name} is already registered in this pod`);
    }
    const consumer = new GroupConsumer(subscription, this.db, this.options, this.logger);
    this.groups.set(subscription.name, consumer);
    if (this.started) void consumer.start();
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    await this.listen();
    await Promise.all([...this.groups.values()].map((consumer) => consumer.start()));
    this.pruneTimer = setInterval(() => void this.prune(), this.options.pruneEveryMs);
  }

  async stop(): Promise<void> {
    this.started = false;
    if (this.pruneTimer) clearInterval(this.pruneTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    await Promise.all([...this.groups.values()].map((consumer) => consumer.stop()));
    const listener = this.listener;
    this.listener = null;
    await listener?.end().catch(() => undefined);
  }

  async publish(events: NewBusEvent[]): Promise<void> {
    const built = events.map((input) => busEvent(input));
    for (let at = 0; at < built.length; at += PUBLISH_BATCH) {
      await this.db.execute(this.publishStatement(built.slice(at, at + PUBLISH_BATCH)));
    }
  }

  /** One batch's insert, fan-out and NOTIFYs, as one statement. */
  protected publishStatement(batch: BusEvent[]): SQL {
    const bodies = pack(
      batch.map((event) => {
        const whole = JSON.stringify({ kind: 'event', event });
        const ref: PublishedEntry = { kind: 'ref', id: event.id, type: event.type };
        return Buffer.byteLength(whole) <= NOTIFY_MAX_BYTES - 2 ? whole : JSON.stringify(ref);
      }),
      NOTIFY_MAX_BYTES,
    );
    return sql`
      ${insertAndFanOut(batch)}, announced AS (
        SELECT pg_notify(${EVENTS_CHANNEL}, string_agg(seq || ':' || type, ','))
        FROM inserted
        HAVING count(*) > 0
      )
      SELECT (SELECT count(*) FROM announced),
        (SELECT count(pg_notify(${PUBLISHED_CHANNEL}, body)) FROM jsonb_array_elements_text(${JSON.stringify(bodies)}::jsonb) AS body)
    `;
  }

  async signal(events: NewBusEvent[]): Promise<void> {
    for (const input of events) {
      await this.db.execute(sql`SELECT pg_notify(${SIGNALS_CHANNEL}, ${signalBody(busEvent(input))})`);
    }
  }

  /**
   * Every pod hears the channel and keeps only what names it: the cost that
   * matters here is NOTIFYs, each one a turn at the lock every notifying
   * commit takes, not the parsing. So a call is packed into as few
   * notifications as fit, all sent by one statement.
   */
  async signalTo(batches: AddressedSignals[]): Promise<void> {
    const entries = batches.flatMap(({ podId, events }) => events.map((input) => `[${JSON.stringify(podId)},${signalBody(busEvent(input))}]`));
    const payloads = pack(entries, NOTIFY_MAX_BYTES);
    if (payloads.length === 0) return;
    await this.db.execute(sql`
      SELECT pg_notify(${ADDRESSED_CHANNEL}, payload) FROM jsonb_array_elements_text(${JSON.stringify(payloads)}::jsonb) AS payload
    `);
  }

  /** One sweep of the log. Exposed so a test does not wait for the timer. */
  async prune(): Promise<number> {
    try {
      // Dead letters first: kept long enough to be looked at, and until they
      // go their events cannot.
      await this.db.execute(sql`
        DELETE FROM event_delivery
        WHERE (subscription, event_seq) IN (
          SELECT subscription, event_seq FROM event_delivery
          WHERE status = 'dead' AND available_at < now() - make_interval(secs => ${this.options.deadRetentionMs / 1000})
          LIMIT 5000
        )
      `);
      const result = await this.db.execute(sql`
        DELETE FROM event
        WHERE seq IN (
          SELECT e.seq FROM event e
          WHERE e.created_at < now() - make_interval(secs => ${this.options.retentionMs / 1000})
            AND NOT EXISTS (SELECT 1 FROM event_delivery d WHERE d.event_seq = e.seq)
          LIMIT 5000
        )
      `);
      return result.rowCount ?? 0;
    } catch (error) {
      this.logger.warn(`prune failed: ${String(error)}`);
      return 0;
    }
  }

  // ── the listener ───────────────────────────────────────────────────────

  /**
   * A connection of its own, never the pool's: LISTEN belongs to a session,
   * and a pooled client handed back would take the subscription with it.
   */
  protected async listen(): Promise<void> {
    const client = new pg.Client({ connectionString: this.connectionString });
    client.on('notification', (message) => void this.onNotification(message.channel, message.payload ?? ''));
    client.on('error', (error) => {
      this.logger.warn(`event listener connection failed: ${String(error)}`);
      this.reconnect(client);
    });
    client.on('end', () => this.reconnect(client));
    try {
      await client.connect();
      await client.query(`LISTEN ${EVENTS_CHANNEL}`);
      await client.query(`LISTEN ${PUBLISHED_CHANNEL}`);
      await client.query(`LISTEN ${SIGNALS_CHANNEL}`);
      await client.query(`LISTEN ${ADDRESSED_CHANNEL}`);
      this.listener = client;
      this.reconnectDelayMs = 1_000;
      // Back after a gap: what was notified meanwhile is gone, so say so.
      if (this.listenedBefore) this.broadcast.resync();
      this.listenedBefore = true;
    } catch (error) {
      this.logger.warn(`could not LISTEN, falling back to polling until it can: ${String(error)}`);
      this.reconnect(client);
    }
  }

  private reconnect(client: pg.Client): void {
    if (!this.started || this.reconnectTimer) return;
    if (this.listener === client) this.listener = null;
    void client.end().catch(() => undefined);
    const delay = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(delay * 2, 30_000);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      // Anything announced while we were deaf is still in the delivery table;
      // a kick makes the groups look now rather than at the next poll.
      for (const consumer of this.groups.values()) consumer.kick();
      void this.listen();
    }, delay);
  }

  private async onNotification(channel: string, payload: string): Promise<void> {
    try {
      if (channel === SIGNALS_CHANNEL) {
        const raw = JSON.parse(payload) as BusEvent & { occurredAt: string };
        await this.broadcast.deliver({ ...raw, occurredAt: new Date(raw.occurredAt) }, 'signal');
        return;
      }
      if (channel === ADDRESSED_CHANNEL) {
        const entries = JSON.parse(payload) as [string, BusEvent & { occurredAt: string }][];
        // Not awaited between entries: handlers start in the order sent, and
        // the next notification cannot cut in ahead of the rest of this one.
        for (const [podId, raw] of entries) {
          if (podId === this.podId) void this.broadcast.deliver({ ...raw, occurredAt: new Date(raw.occurredAt) }, 'signal');
        }
        return;
      }
      if (channel === PUBLISHED_CHANNEL) {
        const entries = JSON.parse(payload) as PublishedEntry[];
        const refs: string[] = [];
        for (const entry of entries) {
          switch (entry.kind) {
            case 'event':
              if (this.broadcast.wants(entry.event.type, 'publish')) await this.broadcast.deliver({ ...entry.event, occurredAt: new Date(entry.event.occurredAt) }, 'publish');
              break;
            case 'ref':
              if (this.broadcast.wants(entry.type, 'publish')) refs.push(entry.id);
              break;
          }
        }
        if (refs.length === 0) return;
        const result = await this.db.execute<LeasedRow>(sql`
          SELECT seq, id, type, tenant_id, key, payload, occurred_at, 1 AS attempts
          FROM event WHERE id IN (${sql.join(refs.map((id) => sql`${id}`), sql`, `)})
          ORDER BY seq
        `);
        for (const row of result.rows) await this.broadcast.deliver(fromRow(row), 'publish');
        return;
      }
      // The log's announcements: for the groups, which lease from it.
      const announced = payload.split(',').map((entry) => entry.slice(entry.indexOf(':') + 1));
      for (const consumer of this.groups.values()) {
        if (announced.some((type) => consumer.matches(type))) consumer.kick();
      }
    } catch (error) {
      this.logger.warn(`could not handle ${channel} notification: ${String(error)}`);
    }
  }
}

/**
 * One group's consumer on this pod. `kick` is idempotent: a kick while a drain
 * is running just asks it to go round once more.
 */
export class GroupConsumer {
  readonly matches: (type: string) => boolean;
  private readonly concurrency: number;
  private readonly maxAttempts: number;
  private draining: Promise<void> | null = null;
  private again = false;
  private stopped = true;
  private registered = false;
  private poll: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly subscription: Subscription,
    private readonly db: Database,
    private readonly options: Required<Omit<PostgresEventBusOptions, 'podId'>>,
    private readonly logger: Logger,
  ) {
    this.matches = topicMatcher(subscription.topics);
    this.concurrency = subscription.concurrency ?? DEFAULT_CONCURRENCY;
    this.maxAttempts = subscription.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  }

  /** Registers and starts draining. A database that is down now is retried on every poll. */
  async start(): Promise<void> {
    this.stopped = false;
    this.poll = setInterval(() => this.kick(), this.options.pollMs);
    await this.register().catch((error: unknown) => this.logger.warn(`${this.subscription.name} could not register: ${String(error)}`));
    this.kick();
  }

  private async register(): Promise<void> {
    if (this.registered) return;
    const topics = `{${this.subscription.topics.map((topic) => `"${topic}"`).join(',')}}`;
    // Last writer wins: during a rolling deploy the newest pods' topics apply.
    await this.db.execute(sql`
      INSERT INTO event_subscription (name, topics, pattern)
      VALUES (${this.subscription.name}, ${topics}::text[], ${topicRegex(this.subscription.topics)})
      ON CONFLICT (name) DO UPDATE SET topics = EXCLUDED.topics, pattern = EXCLUDED.pattern, updated_at = now()
    `);
    this.registered = true;
  }

  /**
   * Lets in-flight handlers finish, for at most a lease: past that another
   * pod may already be handling the same event, so waiting buys nothing and a
   * hung handler would hold up shutdown forever.
   */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.poll) clearInterval(this.poll);
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      this.draining,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, Math.min(this.options.leaseMs, 10_000));
      }),
    ]);
    clearTimeout(timer);
  }

  kick(): void {
    if (this.stopped) return;
    if (this.draining) {
      this.again = true;
      return;
    }
    this.draining = this.drain()
      .catch((error: unknown) => this.logger.warn(`${this.subscription.name} could not drain: ${String(error)}`))
      .finally(() => {
        this.draining = null;
      });
  }

  private async drain(): Promise<void> {
    await this.register();
    do {
      this.again = false;
      for (;;) {
        if (this.stopped) return;
        const leased = await this.leaseBatch();
        if (leased.length === 0) break;
        await Promise.all(leased.map((row) => this.handle(row)));
      }
    } while (this.again);
  }

  private async leaseBatch(): Promise<LeasedRow[]> {
    const result = await this.db.execute<LeasedRow>(sql`
      WITH due AS (
        SELECT subscription, event_seq FROM event_delivery
        WHERE subscription = ${this.subscription.name} AND status = 'pending' AND available_at <= now()
        ORDER BY event_seq
        LIMIT ${this.concurrency}
        FOR UPDATE SKIP LOCKED
      )
      UPDATE event_delivery d
      SET attempts = d.attempts + 1,
          available_at = now() + make_interval(secs => ${this.options.leaseMs / 1000})
      FROM due, event e
      WHERE d.subscription = due.subscription AND d.event_seq = due.event_seq AND e.seq = d.event_seq
      RETURNING e.seq, e.id, e.type, e.tenant_id, e.key, e.payload, e.occurred_at, d.attempts
    `);
    return result.rows;
  }

  private async handle(row: LeasedRow): Promise<void> {
    const event = fromRow(row);
    try {
      await this.subscription.handle(event, { attempt: row.attempts });
      await this.db.execute(sql`
        DELETE FROM event_delivery WHERE subscription = ${this.subscription.name} AND event_seq = ${row.seq}::bigint
      `);
    } catch (error) {
      const message = String(error).slice(0, 2_000);
      if (row.attempts >= this.maxAttempts) {
        this.logger.warn(`${this.subscription.name} dead-lettered ${event.type} ${event.id} after ${row.attempts} attempts: ${message}`);
        await this.db.execute(sql`
          UPDATE event_delivery SET status = 'dead', last_error = ${message}
          WHERE subscription = ${this.subscription.name} AND event_seq = ${row.seq}::bigint
        `);
        return;
      }
      await this.db.execute(sql`
        UPDATE event_delivery
        SET available_at = now() + make_interval(secs => ${retryDelayMs(row.attempts) / 1000}), last_error = ${message}
        WHERE subscription = ${this.subscription.name} AND event_seq = ${row.seq}::bigint
      `);
    }
  }
}

/**
 * `WITH inserted AS (…), fanned AS (…)`: a batch into the log and a delivery
 * row for each matching group, for a statement to go on from. The fan-out
 * CTE runs although nothing reads it: Postgres executes every data-modifying
 * WITH exactly once. The delivery rows' foreign key is checked at the end of
 * the statement, after the events exist.
 */
export function insertAndFanOut(batch: BusEvent[]): SQL {
  const values = sql.join(
    batch.map(
      (event) =>
        sql`(${event.id}, ${event.type}, ${event.tenantId}, ${event.key}, ${JSON.stringify(event.payload)}::jsonb, ${event.occurredAt.toISOString()}::timestamptz)`,
    ),
    sql`, `,
  );
  return sql`
    WITH inserted AS (
      INSERT INTO event (id, type, tenant_id, key, payload, occurred_at)
      VALUES ${values}
      ON CONFLICT (id) DO NOTHING
      RETURNING seq, type
    ), fanned AS (
      INSERT INTO event_delivery (subscription, event_seq)
      SELECT s.name, inserted.seq
      FROM inserted JOIN event_subscription s ON ('.' || inserted.type) ~ s.pattern
      ON CONFLICT DO NOTHING
      RETURNING 1
    )`;
}

export function fromRow(row: LeasedRow): BusEvent {
  return {
    id: row.id,
    type: row.type,
    tenantId: row.tenant_id,
    key: row.key,
    payload: row.payload,
    occurredAt: row.occurred_at instanceof Date ? row.occurred_at : new Date(row.occurred_at),
  };
}

function signalBody(event: BusEvent): string {
  const body = JSON.stringify(event);
  if (Buffer.byteLength(body) <= NOTIFY_MAX_BYTES - 64) return body;
  // A signal is a nudge; the receiver re-reads state. Losing the payload is
  // fine, losing the nudge is what we are avoiding. The headroom is for the
  // pod id an addressed signal is wrapped with.
  return JSON.stringify({ ...event, payload: { truncated: true } });
}

/** JSON array texts of `entries`, each under `maxBytes`. */
function pack(entries: string[], maxBytes: number): string[] {
  const payloads: string[] = [];
  let current: string[] = [];
  let size = 2;
  for (const entry of entries) {
    const bytes = Buffer.byteLength(entry) + 1;
    if (current.length > 0 && size + bytes > maxBytes) {
      payloads.push(`[${current.join(',')}]`);
      current = [];
      size = 2;
    }
    current.push(entry);
    size += bytes;
  }
  if (current.length > 0) payloads.push(`[${current.join(',')}]`);
  return payloads;
}

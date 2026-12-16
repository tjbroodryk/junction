import { hostname } from 'node:os';
import { Logger } from '@nestjs/common';
import { Metrics } from '../../../observability/metrics.js';
import { redisKeys } from '../../../redis-keys.js';
import { duplicateRedis, type RedisClient } from '../../../redis.module.js';
import type { ContinuationScheduler, WakeDedupe, WakeOptions, WakePriority } from '../../application/ports.js';
import { describe } from '../../application/wake-dispatcher.js';
import { PodStopping } from '../../domain/errors.js';
import type { WakeTarget } from '../../domain/wake.js';
import type { Advancer, Drainer } from '../memory/local-scheduler.js';

const DUE_WITHIN_MS = 25;
/** Deliveries a failing wake gets before it is dropped; the sweeper finds the run again. */
const MAX_ATTEMPTS = 10;
/** Delayed wakes moved per script call. */
const MOVE_BATCH = 100;
/** Longest a pod waits between looks at the delayed set, since others add to it without telling it. */
const MOVE_EVERY_MS = 250;
const GROUP = 'pods';
const PRIORITIES: WakePriority[] = ['urgent', 'ongoing', 'new'];

interface Wake {
  target: WakeTarget;
  /** Epoch ms. */
  dueAt: number;
  attempts: number;
  priority: WakePriority;
  /** Keeps two identical delayed wakes apart in the sorted set. */
  nonce?: string;
}

/**
 * Moves what has come due from the delayed set onto the stream for its
 * priority, and returns how many it moved and when the next one is due (or -1).
 * KEYS: delayed, urgent, ongoing, new. ARGV: now, batch.
 */
const MOVE_DUE = `
local due = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[1], 'LIMIT', 0, tonumber(ARGV[2]))
local streams = { urgent = KEYS[2], ongoing = KEYS[3], new = KEYS[4] }
for _, member in ipairs(due) do
  local priority = cjson.decode(member).priority
  redis.call('XADD', streams[priority] or KEYS[3], '*', 'w', member)
  redis.call('ZREM', KEYS[1], member)
end
local next = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')
return { #due, next[2] or '-1' }`;

export interface RedisSchedulerOptions {
  prefix?: string;
  /** Wakes one pod handles at once. */
  concurrency?: number;
  /**
   * How long a delivered wake may go unacknowledged and unrenewed before
   * another pod takes it. A live pod renews its own well inside
   * this, however long the advance; one that died stops renewing.
   */
  claimIdleMs?: number;
}

/**
 * Wakes delivered through Redis Streams.
 *
 * A due wake is an entry on `<prefix>:{sched}:wake:<priority>`, one stream
 * per `WakePriority`, read by every pod through one consumer group, so
 * Redis spreads runs across them. A pod reads only as many as it has
 * free slots, urgent first, and acks a wake once the advance it caused has
 * returned.
 *
 * A delayed wake waits in a sorted set scored by when it is due, and every
 * receiving pod moves what has come due onto the streams, atomically, so
 * a wake is moved once however many look.
 *
 * Redis does not hand a dead consumer's wakes on when its connection drops,
 * as RabbitMQ does. A pod renews the wakes it holds, and the others take
 * any that have gone `claimIdleMs` without renewal. The reaper wakes a dead
 * pod's runs anyway, so this is the backstop, and a wake taken from a
 * pod that was only slow costs one advance that finds the run busy.
 *
 * Duplicate delayed wakes are collapsed by `dedupeKey` through `WakeDedupe`,
 * as with RabbitMQ; immediate wakes are never collapsed.
 */
export class RedisScheduler implements ContinuationScheduler {
  private readonly logger = new Logger(RedisScheduler.name);
  private readonly prefix: string;
  private readonly concurrency: number;
  private readonly claimIdleMs: number;
  private readonly consumer = `${hostname()}-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
  private readonly pendingKeys = new Map<string, number>();
  /** Delivered and not yet acked, by stream, for renewal. */
  private readonly held = new Map<string, Set<string>>();
  private readonly handling = new Set<Promise<void>>();
  private reader: RedisClient | null = null;
  private advancer: Advancer | null = null;
  private drainer: Drainer | null = null;
  private receiving = false;
  private reading: Promise<void> | null = null;
  private slotFreed: (() => void) | null = null;
  private moveTimer: ReturnType<typeof setTimeout> | null = null;
  private moveAt = Number.POSITIVE_INFINITY;
  private renewTimer: ReturnType<typeof setInterval> | null = null;
  private reclaimTimer: ReturnType<typeof setInterval> | null = null;

  /** `dedupe` collapses a repeated delayed wake across every pod; without it, only within this one. */
  constructor(
    private readonly redis: RedisClient,
    options: RedisSchedulerOptions,
    private readonly dedupe?: WakeDedupe,
  ) {
    this.prefix = options.prefix ?? 'junction';
    this.concurrency = options.concurrency ?? 16;
    this.claimIdleMs = options.claimIdleMs ?? 30_000;
  }

  // One hash tag, so every key lands on one slot of a cluster and the move script may touch them all.
  private get delayedKey(): string {
    return redisKeys(this.prefix).sched.delayed;
  }

  private streamOf(priority: WakePriority): string {
    return redisKeys(this.prefix).sched.wake(priority);
  }

  /** Wired after construction because the harness and the drain need the scheduler too. */
  attach(advancer: Advancer, drainer?: Drainer): void {
    this.advancer = advancer;
    this.drainer = drainer ?? null;
  }

  async wake(runId: string, options: WakeOptions = {}): Promise<void> {
    await this.schedule({ kind: 'advance', runId }, options);
  }

  async drain(resourceKey: string, options: WakeOptions = {}): Promise<void> {
    await this.schedule({ kind: 'drain', resourceKey }, options);
  }

  /** Starts moving due wakes and consuming. A Redis down at boot is retried by the loops. */
  async start(): Promise<void> {
    this.receiving = true;
    await this.ensureGroups().catch((error: unknown) => this.logger.warn(`could not reach Redis: ${String(error)}`));
    await this.move();
    this.reading = this.readLoop();
    this.renewTimer = setInterval(() => void this.renew(), Math.max(100, Math.floor(this.claimIdleMs / 3)));
    this.reclaimTimer = setInterval(() => void this.reclaim(), Math.max(100, Math.floor(this.claimIdleMs / 2)));
  }

  /** Stops taking wakes; the ones being handled finish and ack. Undelivered ones stay for other pods. */
  async stopReceiving(): Promise<void> {
    this.receiving = false;
    this.slotFreed?.();
    if (this.moveTimer) clearTimeout(this.moveTimer);
    this.moveTimer = null;
    if (this.reclaimTimer) clearInterval(this.reclaimTimer);
    this.reclaimTimer = null;
    await this.reading;
    this.reading = null;
    await Promise.all([...this.handling]);
    if (this.renewTimer) clearInterval(this.renewTimer);
    this.renewTimer = null;
    // Holding nothing now, so the group can forget this consumer; with wakes held it would drop them.
    if (this.held.size === 0) {
      for (const priority of PRIORITIES) await this.redis.xgroup('DELCONSUMER', this.streamOf(priority), GROUP, this.consumer).catch(() => undefined);
    }
  }

  /** Closes the blocking reader; the shared client is `RedisModule`'s. Does not wait for advances: `stopReceiving`, during the drain, is what does. */
  async stop(): Promise<void> {
    this.receiving = false;
    this.slotFreed?.();
    for (const timer of [this.renewTimer, this.reclaimTimer]) if (timer) clearInterval(timer);
    if (this.moveTimer) clearTimeout(this.moveTimer);
    this.renewTimer = this.reclaimTimer = this.moveTimer = null;
    this.reader?.disconnect();
    this.reader = null;
    await this.reading?.catch(() => undefined);
    this.reading = null;
  }

  /** Blocking reads hold their connection, so they get one of their own. */
  private blocking(): RedisClient {
    if (!this.reader) {
      const reader = duplicateRedis(this.redis);
      reader.on('error', (error: unknown) => this.logger.warn(`Redis connection error: ${String(error)}`));
      this.reader = reader;
    }
    return this.reader;
  }

  private async ensureGroups(): Promise<void> {
    for (const priority of PRIORITIES) {
      // From the start of the stream, so wakes sent before anyone consumed are delivered.
      await this.redis
        .xgroup('CREATE', this.streamOf(priority), GROUP, '0', 'MKSTREAM')
        .catch((error: unknown) => {
          if (!String(error).includes('BUSYGROUP')) throw error;
        });
    }
  }

  private async schedule(target: WakeTarget, options: WakeOptions): Promise<void> {
    const now = Date.now();
    const dueAt = now + Math.max(0, options.delayMs ?? 0);
    const key = options.dedupeKey && dueAt > now ? options.dedupeKey : null;
    if (key && !(await this.takeKey(key, dueAt, now))) return;
    try {
      await this.put({ target, dueAt, attempts: 0, priority: options.priority ?? 'ongoing' });
    } catch (error) {
      // Not sent: the key goes back so the caller's retry, or the sweeper's, can send it.
      if (key) {
        this.pendingKeys.delete(key);
        await this.dedupe?.release(key).catch(() => undefined);
      }
      throw error;
    }
  }

  /** True for the first schedule of a delayed wake's key, in this pod and, with `dedupe`, in any. */
  private async takeKey(key: string, dueAt: number, now: number): Promise<boolean> {
    for (const [pending, due] of this.pendingKeys) if (due + 60_000 < now) this.pendingKeys.delete(pending);
    if (this.pendingKeys.has(key)) return false;
    if (this.dedupe && !(await this.dedupe.take(key, new Date(dueAt)))) return false;
    this.pendingKeys.set(key, dueAt);
    return true;
  }

  /** Onto its stream if due, else into the delayed set. */
  private async put(wake: Wake): Promise<void> {
    if (wake.dueAt - Date.now() <= DUE_WITHIN_MS) {
      await this.redis.xadd(this.streamOf(wake.priority), '*', 'w', JSON.stringify(wake));
      return;
    }
    await this.redis.zadd(this.delayedKey, wake.dueAt, JSON.stringify({ ...wake, nonce: crypto.randomUUID() }));
    if (this.receiving && wake.dueAt < this.moveAt) this.moveIn(wake.dueAt - Date.now());
  }

  // ── delayed ────────────────────────────────────────────────────────────

  private moveIn(ms: number): void {
    if (!this.receiving) return;
    if (this.moveTimer) clearTimeout(this.moveTimer);
    const delay = Math.max(0, Math.min(ms, MOVE_EVERY_MS));
    this.moveAt = Date.now() + delay;
    this.moveTimer = setTimeout(() => void this.move(), delay);
  }

  private async move(): Promise<void> {
    this.moveTimer = null;
    this.moveAt = Number.POSITIVE_INFINITY;
    let next = MOVE_EVERY_MS;
    try {
      const keys = [this.delayedKey, ...PRIORITIES.map((priority) => this.streamOf(priority))];
      const [moved, nextDue] = (await this.redis.eval(MOVE_DUE, keys.length, ...keys, String(Date.now()), String(MOVE_BATCH))) as [number, string];
      next = moved === MOVE_BATCH ? 0 : Number(nextDue) < 0 ? MOVE_EVERY_MS : Number(nextDue) - Date.now();
    } catch (error) {
      this.logger.warn(`moving due wakes failed: ${String(error)}`);
    }
    this.moveIn(next);
  }

  // ── delivery ───────────────────────────────────────────────────────────

  private async readLoop(): Promise<void> {
    while (this.receiving) {
      const free = this.concurrency - this.handling.size;
      if (free <= 0) {
        await new Promise<void>((resolve) => {
          this.slotFreed = resolve;
        });
        this.slotFreed = null;
        continue;
      }
      try {
        let taken = 0;
        // Urgent first, then the rest in order, as far as there are slots.
        for (const priority of PRIORITIES) {
          if (taken >= free) break;
          const entries = await this.read([priority], free - taken, null);
          for (const entry of entries) this.dispatch(entry);
          taken += entries.length;
        }
        if (taken > 0) continue;
        for (const entry of await this.read(PRIORITIES, 1, 1_000)) this.dispatch(entry);
      } catch (error) {
        if (!this.receiving) return;
        if (String(error).includes('NOGROUP')) await this.ensureGroups().catch(() => undefined);
        else this.logger.warn(`reading wakes failed: ${String(error)}`);
        await new Promise((resolve) => setTimeout(resolve, 1_000));
      }
    }
  }

  private async read(priorities: WakePriority[], count: number, blockMs: number | null): Promise<{ stream: string; id: string; body: string }[]> {
    const streams = priorities.map((priority) => this.streamOf(priority));
    const args: (string | number)[] = ['GROUP', GROUP, this.consumer, 'COUNT', count];
    if (blockMs !== null) args.push('BLOCK', blockMs);
    args.push('STREAMS', ...streams, ...streams.map(() => '>'));
    return entriesOf((await this.blocking().call('XREADGROUP', ...args)) as unknown[] | null);
  }

  private dispatch(entry: { stream: string; id: string; body: string }): void {
    const ids = this.held.get(entry.stream) ?? new Set<string>();
    this.held.set(entry.stream, ids);
    ids.add(entry.id);
    const handled = this.handle(entry);
    this.handling.add(handled);
    void handled.finally(() => {
      this.handling.delete(handled);
      this.slotFreed?.();
    });
  }

  private async handle(entry: { stream: string; id: string; body: string }): Promise<void> {
    let wake: Wake;
    try {
      wake = JSON.parse(entry.body) as Wake;
    } catch {
      this.logger.warn('dropped an undecodable wake');
      await this.ack(entry);
      return;
    }
    try {
      Metrics.WakeLateness.observe({}, Math.max(0, Date.now() - wake.dueAt) / 1_000);
      if (wake.target.kind === 'advance') await this.advancer?.advance(wake.target.runId);
      else await this.drainer?.drain(wake.target.resourceKey);
    } catch (error) {
      try {
        if (error instanceof PodStopping) {
          // Back on the stream for a pod that is staying.
          await this.put({ ...wake, dueAt: Date.now() });
        } else {
          const attempts = wake.attempts + 1;
          const what = describe(wake);
          if (attempts >= MAX_ATTEMPTS) {
            this.logger.error(`${what} failed ${attempts} times, dropping the wake: ${String(error)}`);
          } else {
            this.logger.warn(`${what} failed, retrying: ${String(error)}`);
            await this.put({ ...wake, attempts, dueAt: Date.now() + Math.min(1_000 * 2 ** attempts, 120_000) });
          }
        }
      } catch {
        // Not put back, so not acked: another pod takes it once it goes unrenewed.
        this.release(entry);
        return;
      }
    }
    await this.ack(entry);
  }

  /** Acked and deleted together: acking alone leaves the entry in the stream for good. */
  private async ack(entry: { stream: string; id: string }): Promise<void> {
    try {
      await this.redis.multi().xack(entry.stream, GROUP, entry.id).xdel(entry.stream, entry.id).exec();
    } catch (error) {
      this.logger.warn(`could not ack wake ${entry.id}, it will be delivered again: ${String(error)}`);
    }
    this.release(entry);
  }

  private release(entry: { stream: string; id: string }): void {
    const ids = this.held.get(entry.stream);
    ids?.delete(entry.id);
    if (ids?.size === 0) this.held.delete(entry.stream);
  }

  /** Resets the idle time of every wake this pod holds, so nobody takes them mid-advance. */
  private async renew(): Promise<void> {
    for (const [stream, ids] of this.held) {
      if (ids.size === 0) continue;
      await this.redis
        .call('XCLAIM', stream, GROUP, this.consumer, 0, ...ids, 'JUSTID')
        .catch((error: unknown) => this.logger.warn(`renewing wakes failed: ${String(error)}`));
    }
  }

  /** Takes wakes another pod received and stopped renewing, as far as there are slots. */
  private async reclaim(): Promise<void> {
    if (!this.receiving) return;
    try {
      for (const priority of PRIORITIES) {
        const free = this.concurrency - this.handling.size;
        if (free <= 0) return;
        const stream = this.streamOf(priority);
        const reply = (await this.redis.call('XAUTOCLAIM', stream, GROUP, this.consumer, this.claimIdleMs, '0-0', 'COUNT', free)) as [string, [string, string[]][]];
        for (const [id, fields] of reply[1] ?? []) {
          if (!fields) continue;
          this.logger.warn(`took over wake ${id}, which its consumer stopped renewing`);
          this.dispatch({ stream, id, body: fieldOf(fields, 'w') });
        }
      }
    } catch (error) {
      this.logger.warn(`reclaiming wakes failed: ${String(error)}`);
    }
  }
}

type StreamMessages = [string, string[] | null][];

/** Per stream as `[stream, messages]` pairs, or flattened to `stream, messages, …` when the reply came back as a map. */
function entriesOf(reply: unknown[] | null): { stream: string; id: string; body: string }[] {
  const pairs: [string, StreamMessages][] = [];
  if (reply && typeof reply[0] === 'string') {
    for (let i = 0; i < reply.length; i += 2) pairs.push([reply[i] as string, reply[i + 1] as StreamMessages]);
  } else {
    pairs.push(...((reply ?? []) as [string, StreamMessages][]));
  }
  const entries: { stream: string; id: string; body: string }[] = [];
  for (const [stream, messages] of pairs) {
    for (const [id, fields] of messages) if (fields) entries.push({ stream, id, body: fieldOf(fields, 'w') });
  }
  return entries;
}

function fieldOf(fields: string[], name: string): string {
  for (let i = 0; i < fields.length; i += 2) if (fields[i] === name) return fields[i + 1] ?? '';
  return '';
}

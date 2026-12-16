import { hostname } from 'node:os';
import { Logger } from '@nestjs/common';
import type { ChainableCommander } from 'ioredis';
import { newPodId } from '../../../kernel/index.js';
import { redisKeys } from '../../../redis-keys.js';
import { duplicateRedis, type RedisClient } from '../../../redis.module.js';
import { busEvent, retryDelayMs, topicMatcher, type BusEvent, type NewBusEvent } from '../../domain/bus-event.js';
import {
  DEFAULT_CONCURRENCY,
  DEFAULT_MAX_ATTEMPTS,
  LocalBroadcast,
  type AddressedSignals,
  type EventBus,
  type Subscription,
} from '../../application/event-bus.js';

/** How long published events stay on the stream for a group that has not read them. */
const RETENTION_MS = 24 * 60 * 60_000;
/** Dead letters kept per group, roughly. */
const DEAD_KEPT = 10_000;
/** Longest between looks at a group's retries, since another pod may have scheduled them. */
const MOVE_EVERY_MS = 250;
const MOVE_BATCH = 100;

/** Moves a group's retries that have come due onto its retry stream. KEYS: retry set, retry stream. ARGV: now, batch. */
const MOVE_DUE = `
local due = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[1], 'LIMIT', 0, tonumber(ARGV[2]))
for _, member in ipairs(due) do
  local retry = cjson.decode(member)
  redis.call('XADD', KEYS[2], '*', 'e', retry.e, 'a', retry.a)
  redis.call('ZREM', KEYS[1], member)
end
return #due`;

export interface RedisEventBusOptions {
  /** Prefixes every key and channel, so two installs can share a Redis. */
  prefix?: string;
  /** How long a group's delivered event may go unacknowledged and unrenewed before another pod takes it. */
  claimIdleMs?: number;
  /** `POD_ID`; a fresh one when not given. */
  podId?: string;
}

type Entry = { stream: string; id: string; fields: string[] };

/**
 * The bus on Redis.
 *
 * A group registers its topics in `<prefix>:{bus}:groups` when a pod starts
 * it, and has a stream of its own, `<prefix>:{bus}:group:<name>`, read
 * through one consumer group, so pods running the same group compete for its
 * entries and Redis spreads them. A publish goes onto the stream of each
 * registered group whose topics match it, and nowhere if none does: like a
 * broker exchange with no queue bound. Publishers read the registry at most
 * once a second, so a group started on another pod hears what is published
 * from then on, give or take that second. A group's stream is trimmed to a
 * day, which is how long a group that is not running keeps its backlog.
 *
 * A failed event waits in the group's `<prefix>:{bus}:backoff:<group>` until
 * its retry is due, then goes onto `<prefix>:{bus}:retry:<group>`, a stream
 * read beside the group's own, with its attempt number; past
 * `maxAttempts` it goes to `<prefix>:{bus}:dead:<group>`. A pod renews what
 * it holds, and the others take entries left unrenewed for `claimIdleMs`.
 *
 * Broadcast is Pub/Sub, a channel per event type for durable publishes and
 * for signals, and one per pod for `signalTo`. A pod pattern-subscribes to
 * the topics its listeners want and no others, so it is not sent every
 * event in the deployment. A glob is looser than a topic (`*` crosses dots),
 * so what arrives is matched again locally, and an event two patterns both
 * match arrives twice and is handled once. Nothing is stored, which is the
 * semantics broadcast promises; a subscriber connection that drops and comes
 * back resyncs.
 */
export class RedisEventBus implements EventBus {
  readonly podId: string;
  private readonly logger = new Logger(RedisEventBus.name);
  private readonly prefix: string;
  private readonly claimIdleMs: number;
  private readonly consumer: string;
  private readonly broadcast = new LocalBroadcast();
  private readonly groups: Subscription[] = [];
  private readonly running: GroupConsumer[] = [];
  private subscriber: RedisClient | null = null;
  private readonly patterns = new Set<string>();
  /** Recently delivered broadcasts, by source and id, so overlapping patterns hand one over once. */
  private readonly recent = new Set<string>();
  private routes: { at: number; groups: { name: string; matches: (type: string) => boolean }[] } | null = null;
  private started = false;

  constructor(
    private readonly redis: RedisClient,
    options: RedisEventBusOptions,
  ) {
    this.prefix = options.prefix ?? 'junction';
    this.claimIdleMs = options.claimIdleMs ?? 30_000;
    this.podId = options.podId ?? newPodId();
    this.consumer = `${hostname()}-${this.podId}`;
  }

  private get registryKey(): string {
    return redisKeys(this.prefix).bus.groups;
  }

  private groupStream(name: string): string {
    return redisKeys(this.prefix).bus.group(name);
  }

  private channel(kind: 'event' | 'signal', type: string): string {
    return redisKeys(this.prefix).bus.channel(kind, type);
  }

  private address(podId: string): string {
    return redisKeys(this.prefix).bus.podChannel(podId);
  }

  subscribe(subscription: Subscription): void {
    if (subscription.delivery === 'broadcast') {
      this.broadcast.add(subscription);
      if (this.started) void this.listen().catch((error: unknown) => this.logger.warn(`could not start ${subscription.name}: ${String(error)}`));
      return;
    }
    this.groups.push(subscription);
    if (this.started) void this.consume(subscription).catch((error: unknown) => this.logger.warn(`could not start ${subscription.name}: ${String(error)}`));
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    if (this.broadcast.size > 0) await this.listen();
    for (const group of this.groups) await this.consume(group);
  }

  async stop(): Promise<void> {
    this.started = false;
    await Promise.all(this.running.splice(0).map((group) => group.stop()));
    this.subscriber?.disconnect();
    this.subscriber = null;
  }

  async publish(events: NewBusEvent[]): Promise<void> {
    if (events.length === 0) return;
    const groups = await this.registeredGroups();
    const multi = this.redis.multi();
    const minId = `${Date.now() - RETENTION_MS}-0`;
    for (const input of events) {
      const event = busEvent(input);
      const body = JSON.stringify(event);
      for (const group of groups) if (group.matches(event.type)) multi.xadd(this.groupStream(group.name), 'MINID', '~', minId, '*', 'e', body);
      multi.publish(this.channel('event', event.type), body);
    }
    await execOrThrow(multi);
  }

  async signal(events: NewBusEvent[]): Promise<void> {
    if (events.length === 0) return;
    const multi = this.redis.multi();
    for (const input of events) {
      const event = busEvent(input);
      multi.publish(this.channel('signal', event.type), JSON.stringify(event));
    }
    await execOrThrow(multi);
  }

  /** One message per pod, on that pod's own channel. */
  async signalTo(batches: AddressedSignals[]): Promise<void> {
    const addressed = batches.filter((batch) => batch.events.length > 0);
    if (addressed.length === 0) return;
    const multi = this.redis.multi();
    for (const { podId, events } of addressed) multi.publish(this.address(podId), JSON.stringify(events.map((input) => busEvent(input))));
    await execOrThrow(multi);
  }

  // ── broadcast ──────────────────────────────────────────────────────────

  /** Subscribes once, then pattern-subscribes to whatever the listeners now want that it does not have yet. */
  private async listen(): Promise<void> {
    if (!this.subscriber) {
      const subscriber = duplicateRedis(this.redis);
      this.subscriber = subscriber;
      subscriber.on('error', (error) => this.logger.warn(`Redis broadcast connection error: ${String(error)}`));
      let readyBefore = false;
      // ioredis subscribes again on reconnect; whatever was published in between is gone.
      subscriber.on('ready', () => {
        if (readyBefore) this.broadcast.resync();
        readyBefore = true;
      });
      const published = this.channel('event', '');
      subscriber.on('pmessage', (_pattern: string, channel: string, message: string) => {
        try {
          this.hear(decode(JSON.parse(message)), channel.startsWith(published) ? 'publish' : 'signal');
        } catch (error) {
          this.logger.warn(`dropped an undecodable broadcast: ${String(error)}`);
        }
      });
      subscriber.on('message', (_channel: string, message: string) => {
        try {
          for (const event of JSON.parse(message) as unknown[]) void this.broadcast.deliver(decode(event), 'signal');
        } catch (error) {
          this.logger.warn(`dropped an undecodable broadcast: ${String(error)}`);
        }
      });
      await subscriber.subscribe(this.address(this.podId));
    }
    const wanted = [
      ...this.broadcast.publishTopics().map((topic) => this.channel('event', globOf(topic))),
      ...this.broadcast.topics().map((topic) => this.channel('signal', globOf(topic))),
    ].filter((pattern) => !this.patterns.has(pattern));
    if (wanted.length === 0) return;
    for (const pattern of wanted) this.patterns.add(pattern);
    await this.subscriber.psubscribe(...wanted);
  }

  private hear(event: BusEvent, source: 'publish' | 'signal'): void {
    const key = `${source}:${event.id}`;
    if (this.recent.has(key)) return;
    this.recent.add(key);
    if (this.recent.size > 4_096) {
      for (const old of this.recent) {
        this.recent.delete(old);
        if (this.recent.size <= 2_048) break;
      }
    }
    void this.broadcast.deliver(event, source);
  }

  // ── groups ─────────────────────────────────────────────────────────────

  /** The registry, read at most once a second. */
  private async registeredGroups(): Promise<{ name: string; matches: (type: string) => boolean }[]> {
    if (this.routes && Date.now() - this.routes.at < 1_000) return this.routes.groups;
    const registered = await this.redis.hgetall(this.registryKey);
    const groups = Object.entries(registered).flatMap(([name, topics]) => {
      try {
        return [{ name, matches: topicMatcher(JSON.parse(topics) as string[]) }];
      } catch {
        return [];
      }
    });
    this.routes = { at: Date.now(), groups };
    return groups;
  }

  private async consume(subscription: Subscription): Promise<void> {
    // Registered first, so publishes from here on are routed to it.
    await this.redis.hset(this.registryKey, subscription.name, JSON.stringify(subscription.topics));
    this.routes = null;
    const keys = {
      events: this.groupStream(subscription.name),
      retries: redisKeys(this.prefix).bus.retry(subscription.name),
      retrySet: redisKeys(this.prefix).bus.backoff(subscription.name),
      dead: redisKeys(this.prefix).bus.dead(subscription.name),
    };
    const group = new GroupConsumer(this.redis, subscription, keys, this.consumer, this.claimIdleMs, this.logger);
    this.running.push(group);
    await group.start();
  }
}

/** One group subscription on this pod: its reads, retries and renewals. */
class GroupConsumer {
  private readonly matches: (type: string) => boolean;
  private readonly concurrency: number;
  private readonly maxAttempts: number;
  private readonly held = new Map<string, Set<string>>();
  private readonly handling = new Set<Promise<void>>();
  private reader: RedisClient | null = null;
  private running = false;
  private reading: Promise<void> | null = null;
  private slotFreed: (() => void) | null = null;
  private timers: ReturnType<typeof setInterval>[] = [];
  private moveTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly redis: RedisClient,
    private readonly subscription: Subscription,
    private readonly keys: { events: string; retries: string; retrySet: string; dead: string },
    private readonly consumer: string,
    private readonly claimIdleMs: number,
    private readonly logger: Logger,
  ) {
    this.matches = topicMatcher(subscription.topics);
    this.concurrency = subscription.concurrency ?? DEFAULT_CONCURRENCY;
    this.maxAttempts = subscription.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  }

  private get name(): string {
    return this.subscription.name;
  }

  async start(): Promise<void> {
    // A Redis down at boot: the read loop creates the groups once it answers.
    await this.ensureGroups().catch((error: unknown) => this.logger.warn(`${this.name} could not reach Redis: ${String(error)}`));
    this.reader = duplicateRedis(this.redis);
    this.reader.on('error', (error: unknown) => this.logger.warn(`Redis connection error: ${String(error)}`));
    this.running = true;
    this.reading = this.readLoop();
    void this.move();
    this.timers = [
      setInterval(() => void this.renew(), Math.max(100, Math.floor(this.claimIdleMs / 3))),
      setInterval(() => void this.reclaim(), Math.max(100, Math.floor(this.claimIdleMs / 2))),
    ];
  }

  async stop(): Promise<void> {
    this.running = false;
    this.slotFreed?.();
    for (const timer of this.timers) clearInterval(timer);
    if (this.moveTimer) clearTimeout(this.moveTimer);
    this.reader?.disconnect();
    this.reader = null;
    await this.reading?.catch(() => undefined);
  }

  private async ensureGroups(): Promise<void> {
    // From the start: the stream is this group's alone, and holds only what was routed to it.
    await this.redis.xgroup('CREATE', this.keys.events, this.name, '0', 'MKSTREAM').catch(ignoreBusyGroup);
    await this.redis.xgroup('CREATE', this.keys.retries, this.name, '0', 'MKSTREAM').catch(ignoreBusyGroup);
  }

  private async readLoop(): Promise<void> {
    const streams = [this.keys.retries, this.keys.events];
    while (this.running) {
      const free = this.concurrency - this.handling.size;
      if (free <= 0) {
        await new Promise<void>((resolve) => {
          this.slotFreed = resolve;
        });
        this.slotFreed = null;
        continue;
      }
      try {
        const reader = this.reader;
        if (!reader) return;
        const reply = await reader.call('XREADGROUP', 'GROUP', this.name, this.consumer, 'COUNT', free, 'BLOCK', 1_000, 'STREAMS', ...streams, '>', '>');
        for (const entry of entriesOf(reply as unknown[] | null)) this.dispatch(entry);
      } catch (error) {
        if (!this.running) return;
        if (String(error).includes('NOGROUP')) await this.ensureGroups().catch(() => undefined);
        else this.logger.warn(`${this.name} reading events failed: ${String(error)}`);
        await new Promise((resolve) => setTimeout(resolve, 1_000));
      }
    }
  }

  private dispatch(entry: Entry): void {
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

  private async handle(entry: Entry): Promise<void> {
    const body = fieldOf(entry.fields, 'e');
    const attempt = entry.stream === this.keys.retries ? Number(fieldOf(entry.fields, 'a')) || 1 : 1;
    let event: BusEvent;
    try {
      event = decode(JSON.parse(body));
    } catch (error) {
      // Nothing will ever parse it; retrying would only delay the dead letter.
      if (await this.reroute(this.dead(body, attempt, `undecodable: ${String(error)}`))) await this.ack(entry);
      return;
    }
    // Routed under topics the group has since changed.
    if (!this.matches(event.type)) {
      await this.ack(entry);
      return;
    }
    try {
      await this.subscription.handle(event, { attempt });
      await this.ack(entry);
    } catch (error) {
      const failure = String(error).slice(0, 2_000);
      if (attempt >= this.maxAttempts) {
        this.logger.warn(`${this.name} dead-lettered ${event.type} ${event.id} after ${attempt} attempts: ${failure}`);
        if (await this.reroute(this.dead(body, attempt, failure))) await this.ack(entry);
        return;
      }
      const retry = JSON.stringify({ e: body, a: String(attempt + 1), nonce: crypto.randomUUID() });
      if (await this.reroute(() => this.redis.zadd(this.keys.retrySet, Date.now() + retryDelayMs(attempt), retry))) await this.ack(entry);
    }
  }

  private dead(body: string, attempt: number, error: string): () => Promise<unknown> {
    return () => this.redis.xadd(this.keys.dead, 'MAXLEN', '~', DEAD_KEPT, '*', 'e', body, 'a', String(attempt), 'error', error);
  }

  /** False when the retry or dead letter did not land: the entry stays unacked, and is delivered again. */
  private async reroute(write: () => Promise<unknown>): Promise<boolean> {
    try {
      await write();
      return true;
    } catch (error) {
      this.logger.warn(`${this.name} could not reroute a failed event: ${String(error)}`);
      return false;
    }
  }

  /** Acked and deleted together: both streams are this group's alone, and acking alone leaves the entry for good. */
  private async ack(entry: Entry): Promise<void> {
    try {
      await this.redis.multi().xack(entry.stream, this.name, entry.id).xdel(entry.stream, entry.id).exec();
    } catch (error) {
      this.logger.warn(`${this.name} could not ack ${entry.id}, it will be delivered again: ${String(error)}`);
    }
    const ids = this.held.get(entry.stream);
    ids?.delete(entry.id);
    if (ids?.size === 0) this.held.delete(entry.stream);
  }

  private async move(): Promise<void> {
    this.moveTimer = null;
    if (!this.running) return;
    let next = MOVE_EVERY_MS;
    try {
      const moved = (await this.redis.eval(MOVE_DUE, 2, this.keys.retrySet, this.keys.retries, String(Date.now()), String(MOVE_BATCH))) as number;
      if (moved === MOVE_BATCH) next = 0;
    } catch (error) {
      this.logger.warn(`${this.name} moving due retries failed: ${String(error)}`);
    }
    if (this.running) this.moveTimer = setTimeout(() => void this.move(), next);
  }

  private async renew(): Promise<void> {
    for (const [stream, ids] of this.held) {
      if (ids.size === 0) continue;
      await this.redis.call('XCLAIM', stream, this.name, this.consumer, 0, ...ids, 'JUSTID').catch(() => undefined);
    }
  }

  private async reclaim(): Promise<void> {
    if (!this.running) return;
    try {
      for (const stream of [this.keys.retries, this.keys.events]) {
        const free = this.concurrency - this.handling.size;
        if (free <= 0) return;
        const reply = (await this.redis.call('XAUTOCLAIM', stream, this.name, this.consumer, this.claimIdleMs, '0-0', 'COUNT', free)) as [string, [string, string[] | null][]];
        for (const [id, fields] of reply[1] ?? []) if (fields) this.dispatch({ stream, id, fields });
      }
    } catch (error) {
      this.logger.warn(`${this.name} reclaiming events failed: ${String(error)}`);
    }
  }
}

async function execOrThrow(multi: ChainableCommander): Promise<void> {
  const results = await multi.exec();
  const failed = results?.find(([error]) => error);
  if (failed?.[0]) throw failed[0];
}

/**
 * A topic as a Pub/Sub glob, never narrower than the topic: `*` and `#`
 * become `*`, and `#` takes its dot with it, since it may match no words
 * (`run.#` is `run*`, which hears `run` too). Words are `[a-z0-9_-]`, so
 * nothing needs escaping.
 */
function globOf(topic: string): string {
  return topic.replace(/\.#|#\.|#/g, '*').replace(/\*+/g, '*');
}

function ignoreBusyGroup(error: unknown): void {
  if (!String(error).includes('BUSYGROUP')) throw error;
}

function decode(raw: unknown): BusEvent {
  const event = raw as BusEvent & { occurredAt: string };
  return { ...event, occurredAt: new Date(event.occurredAt) };
}

/** Per stream as `[stream, messages]` pairs, or flattened to `stream, messages, …` when the reply came back as a map. */
function entriesOf(reply: unknown[] | null): Entry[] {
  const pairs: [string, [string, string[] | null][]][] = [];
  if (reply && typeof reply[0] === 'string') {
    for (let i = 0; i < reply.length; i += 2) pairs.push([reply[i] as string, reply[i + 1] as [string, string[] | null][]]);
  } else {
    pairs.push(...((reply ?? []) as [string, [string, string[] | null][]][]));
  }
  const entries: Entry[] = [];
  for (const [stream, messages] of pairs) for (const [id, fields] of messages) if (fields) entries.push({ stream, id, fields });
  return entries;
}

function fieldOf(fields: string[], name: string): string {
  for (let i = 0; i < fields.length; i += 2) if (fields[i] === name) return fields[i + 1] ?? '';
  return '';
}

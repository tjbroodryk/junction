import { Logger } from '@nestjs/common';
import amqp, { type ChannelModel, type ConfirmChannel, type ConsumeMessage } from 'amqplib';
import { Metrics } from '../../../observability/metrics.js';
import type { ContinuationScheduler, WakeDedupe, WakeOptions, WakePriority } from '../../application/ports.js';
import { describe } from '../../application/wake-dispatcher.js';
import { PodStopping } from '../../domain/errors.js';
import type { WakeTarget } from '../../domain/wake.js';
import type { Advancer, Drainer } from '../memory/local-scheduler.js';

/**
 * Delay queues, each with one fixed TTL. RabbitMQ expires messages only from
 * the head of a queue, so one queue with mixed per-message TTLs would hold a
 * short delay behind a long one. A wake waits in the longest tier that fits
 * what is left of its delay, dead-letters back into the wake queue, and is
 * routed again until it is due: never more than a few hops, and early by at
 * most `DUE_WITHIN_MS`.
 */
const TIERS_MS = [250, 1_000, 4_000, 16_000, 64_000, 256_000, 1_024_000, 4_096_000, 16_384_000, 65_536_000];
const DUE_WITHIN_MS = 25;
/** Deliveries a failing wake gets before it is dropped; the sweeper finds the run again. */
const MAX_ATTEMPTS = 10;

interface Wake {
  target: WakeTarget;
  /** Epoch ms. */
  dueAt: number;
  attempts: number;
  /** Absent on a wake sent before priorities: `ongoing`. */
  priority?: WakePriority;
}

/** The message priority for each, on a queue with `x-max-priority` 2: the broker delivers higher first. */
const MESSAGE_PRIORITY: Record<WakePriority, number> = { new: 0, ongoing: 1, urgent: 2 };

export interface RabbitMqSchedulerOptions {
  url: string;
  prefix?: string;
  /** Wakes one pod handles at once. */
  concurrency?: number;
  /** Shown on the broker's connection list. */
  connectionName?: string;
}

/**
 * Wakes delivered through RabbitMQ.
 *
 * A wake is a persistent message on `<prefix>.harness.wake`, and every pod
 * consumes that one queue, so the broker spreads runs across them. It is a
 * priority queue, so runs under way go ahead of new ones (`WakePriority`). A pod
 * acks a wake only once the advance it caused has returned. One that dies
 * mid-advance leaves its wakes unacked, and the broker hands them to another
 * pod as soon as the connection goes. That is the redelivery half of
 * recovering from a dead pod; the other half, voiding the dead pod's leases so the
 * redelivered advance is not turned away as busy, is the reaper's, which is
 * why this pairs with a liveness adapter rather than replacing one.
 *
 * Duplicate delayed wakes are collapsed by `dedupeKey` across every pod,
 * through `WakeDedupe`; immediate wakes are never collapsed.
 */
export class RabbitMqScheduler implements ContinuationScheduler {
  private readonly logger = new Logger(RabbitMqScheduler.name);
  private readonly prefix: string;
  private readonly concurrency: number;
  private readonly pendingKeys = new Map<string, number>();
  private readonly handling = new Set<Promise<void>>();
  private connecting: Promise<{ model: ChannelModel; channel: ConfirmChannel }> | null = null;
  private advancer: Advancer | null = null;
  private drainer: Drainer | null = null;
  private consumerTag: string | null = null;
  private receiving = false;
  private stopped = false;
  private reconnectDelayMs = 1_000;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  /** `dedupe` collapses a repeated delayed wake across every pod; without it, only within this one. */
  constructor(
    private readonly options: RabbitMqSchedulerOptions,
    private readonly dedupe?: WakeDedupe,
  ) {
    this.prefix = options.prefix ?? 'junction';
    this.concurrency = options.concurrency ?? 16;
  }

  // A queue's arguments cannot change once declared: a broker that has this
  // queue without `x-max-priority` refuses to start the consumer until it is deleted.
  private get wakeQueue(): string {
    return `${this.prefix}.harness.wake`;
  }

  private tierQueue(ms: number): string {
    return `${this.prefix}.harness.delay.${ms}`;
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

  /** Starts consuming. Not awaited past a failure: a broker down at boot is reconnected to. */
  async start(): Promise<void> {
    this.receiving = true;
    this.stopped = false;
    await this.connection().catch((error: unknown) => this.logger.warn(`could not reach RabbitMQ: ${String(error)}`));
  }

  /** Stops taking wakes; the ones being handled finish and ack. Undelivered ones stay for other pods. */
  async stopReceiving(): Promise<void> {
    this.receiving = false;
    const connected = await this.connecting?.catch(() => null);
    if (connected && this.consumerTag) await connected.channel.cancel(this.consumerTag).catch(() => undefined);
    this.consumerTag = null;
    await Promise.all([...this.handling]);
  }

  /** Closes the connection. Does not wait for advances: `stopReceiving`, during the drain, is what does. */
  async stop(): Promise<void> {
    this.receiving = false;
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    const connected = await this.connecting?.catch(() => null);
    this.connecting = null;
    await connected?.model.close().catch(() => undefined);
  }

  private async schedule(target: WakeTarget, options: WakeOptions): Promise<void> {
    const now = Date.now();
    const dueAt = now + Math.max(0, options.delayMs ?? 0);
    const key = options.dedupeKey && dueAt > now ? options.dedupeKey : null;
    if (key && !(await this.takeKey(key, dueAt, now))) return;
    try {
      const { channel } = await this.connection();
      this.route(channel, { target, dueAt, attempts: 0, priority: options.priority ?? 'ongoing' });
      await channel.waitForConfirms();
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

  /** Into the wake queue if due, else into the longest delay tier that fits. */
  private route(channel: ConfirmChannel, wake: Wake): void {
    const remaining = wake.dueAt - Date.now();
    const body = Buffer.from(JSON.stringify(wake));
    // Kept through a delay tier: dead-lettering keeps a message's properties.
    const properties = { persistent: true, contentType: 'application/json', priority: MESSAGE_PRIORITY[wake.priority ?? 'ongoing'] };
    if (remaining <= DUE_WITHIN_MS) {
      channel.sendToQueue(this.wakeQueue, body, properties);
      return;
    }
    const tier = [...TIERS_MS].reverse().find((ms) => ms <= remaining) ?? Math.min(...TIERS_MS);
    channel.sendToQueue(this.tierQueue(tier), body, properties);
  }

  // ── connection ─────────────────────────────────────────────────────────

  private connection(): Promise<{ model: ChannelModel; channel: ConfirmChannel }> {
    if (!this.connecting) {
      this.connecting = this.connect();
      this.connecting.catch(() => {
        this.connecting = null;
        this.scheduleReconnect();
      });
    }
    return this.connecting;
  }

  private async connect(): Promise<{ model: ChannelModel; channel: ConfirmChannel }> {
    const model = await amqp.connect(this.options.url, { clientProperties: { connection_name: this.options.connectionName ?? 'junction scheduler' } });
    model.on('error', (error) => this.logger.warn(`RabbitMQ connection error: ${String(error)}`));
    model.on('close', () => {
      this.connecting = null;
      this.consumerTag = null;
      this.scheduleReconnect();
    });
    const channel = await model.createConfirmChannel();
    channel.on('error', (error) => this.logger.warn(`scheduler channel error: ${String(error)}`));
    // A channel the broker closed stays closed; recycling the connection rebuilds everything.
    channel.on('close', () => void model.close().catch(() => undefined));
    await channel.assertQueue(this.wakeQueue, { durable: true, arguments: { 'x-max-priority': 2 } });
    for (const ms of TIERS_MS) {
      await channel.assertQueue(this.tierQueue(ms), {
        durable: true,
        arguments: { 'x-message-ttl': ms, 'x-dead-letter-exchange': '', 'x-dead-letter-routing-key': this.wakeQueue },
      });
    }
    if (this.receiving) {
      await channel.prefetch(this.concurrency);
      const { consumerTag } = await channel.consume(this.wakeQueue, (message) => {
        if (!message) return;
        const handled = this.handle(channel, message);
        this.handling.add(handled);
        void handled.finally(() => this.handling.delete(handled));
      });
      this.consumerTag = consumerTag;
    }
    this.reconnectDelayMs = 1_000;
    return { model, channel };
  }

  private scheduleReconnect(): void {
    if (this.stopped || !this.receiving || this.reconnectTimer) return;
    const delay = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(delay * 2, 30_000);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connection().catch(() => undefined);
    }, delay);
  }

  // ── delivery ───────────────────────────────────────────────────────────

  private async handle(channel: ConfirmChannel, message: ConsumeMessage): Promise<void> {
    let wake: Wake;
    try {
      wake = JSON.parse(message.content.toString('utf8')) as Wake;
    } catch {
      this.logger.warn('dropped an undecodable wake');
      settle(channel, message, 'ack');
      return;
    }
    try {
      if (wake.dueAt - Date.now() > DUE_WITHIN_MS) {
        // Back from a delay tier and still early: another hop.
        this.route(channel, wake);
        await channel.waitForConfirms();
        settle(channel, message, 'ack');
        return;
      }
      Metrics.WakeLateness.observe({}, Math.max(0, Date.now() - wake.dueAt) / 1_000);
      if (wake.target.kind === 'advance') await this.advancer?.advance(wake.target.runId);
      else await this.drainer?.drain(wake.target.resourceKey);
      settle(channel, message, 'ack');
    } catch (error) {
      if (error instanceof PodStopping) {
        // Back on the queue for a pod that is staying.
        settle(channel, message, 'requeue');
        return;
      }
      const attempts = wake.attempts + 1;
      const what = describe(wake);
      if (attempts >= MAX_ATTEMPTS) {
        this.logger.error(`${what} failed ${attempts} times, dropping the wake: ${String(error)}`);
      } else {
        this.logger.warn(`${what} failed, retrying: ${String(error)}`);
        try {
          this.route(channel, { ...wake, attempts, dueAt: Date.now() + Math.min(1_000 * 2 ** attempts, 120_000) });
          await channel.waitForConfirms();
        } catch {
          // The channel is gone; unacked, the broker redelivers it anyway.
          return;
        }
      }
      settle(channel, message, 'ack');
    }
  }
}

/** On a channel that has closed since delivery there is nothing to settle: the broker redelivers what was not acked. */
function settle(channel: ConfirmChannel, message: ConsumeMessage, how: 'ack' | 'requeue'): void {
  try {
    if (how === 'ack') channel.ack(message);
    else channel.nack(message, false, true);
  } catch {
    // Closed.
  }
}

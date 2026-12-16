import { Logger } from '@nestjs/common';
import amqp, { type ChannelModel, type ConfirmChannel, type ConsumeMessage } from 'amqplib';
import { newPodId } from '../../../kernel/index.js';
import { busEvent, retryDelayMs, type BusEvent, type NewBusEvent } from '../../domain/bus-event.js';
import {
  DEFAULT_CONCURRENCY,
  DEFAULT_MAX_ATTEMPTS,
  LocalBroadcast,
  type AddressedSignals,
  type EventBus,
  type Subscription,
} from '../../application/event-bus.js';

const ATTEMPT_HEADER = 'x-junction-attempt';
const ERROR_HEADER = 'x-junction-error';

export interface RabbitMqEventBusOptions {
  url: string;
  /** Prefixes every exchange and queue, so two installs can share a vhost. */
  prefix?: string;
  /** `POD_ID`; a fresh one when not given. */
  podId?: string;
}

interface Connected {
  model: ChannelModel;
  publisher: ConfirmChannel;
  broadcast: { channel: ConfirmChannel; queue: string } | null;
  /** Consumers are attached once per connection, by `start` or by a reconnect after it. */
  consuming: boolean;
}

/**
 * The bus on RabbitMQ.
 *
 * Two topic exchanges: `<prefix>.events` for durable events and
 * `<prefix>.signals` for signals. A group is a durable queue named for it and
 * bound to the events exchange, so every pod consuming that queue competes
 * for its messages and the broker does the load balancing. Broadcast is one
 * exclusive, auto-deleted queue per pod bound to both exchanges — it lives
 * exactly as long as the connection does, which is the semantics broadcast
 * promises.
 *
 * Retries without the delayed-message plugin: a failed message is republished
 * to `<queue>.retry.<attempt>`, a queue with a fixed TTL for that attempt that
 * dead-letters back into the main queue when it expires. One TTL per queue
 * because RabbitMQ only expires from the head, and mixed TTLs in one queue
 * would hold a short retry behind a long one. Past `maxAttempts` the message
 * goes to `<queue>.dead`.
 *
 * Topics a group no longer lists are not unbound. Removing one is an
 * operational change, made on the broker.
 */
export class RabbitMqEventBus implements EventBus {
  readonly podId: string;
  private readonly logger = new Logger(RabbitMqEventBus.name);
  private readonly prefix: string;
  private readonly groups: Subscription[] = [];
  private readonly broadcast = new LocalBroadcast();
  private readonly broadcastTopics = new Set<string>();
  private connecting: Promise<Connected> | null = null;
  private started = false;
  private reconnectDelayMs = 1_000;
  private attachedBefore = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly options: RabbitMqEventBusOptions) {
    this.prefix = options.prefix ?? 'junction';
    this.podId = options.podId ?? newPodId();
  }

  private get eventsExchange(): string {
    return `${this.prefix}.events`;
  }

  private get signalsExchange(): string {
    return `${this.prefix}.signals`;
  }

  subscribe(subscription: Subscription): void {
    if (subscription.delivery === 'broadcast') {
      this.broadcast.add(subscription);
      for (const topic of subscription.topics) this.broadcastTopics.add(topic);
    } else {
      this.groups.push(subscription);
    }
    if (!this.started || !this.connecting) return;
    void this.connecting
      .then((connected) => {
        if (!connected.consuming) return;
        return subscription.delivery === 'broadcast'
          ? this.bindBroadcast(connected, subscription.topics, subscription.signalsOnly ? [] : subscription.topics)
          : this.consumeGroup(connected.model, subscription);
      })
      .catch((error: unknown) => this.logger.warn(`could not start ${subscription.name}: ${String(error)}`));
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    // A publish before start may already have connected without consumers.
    await this.attach(await this.connection());
  }

  async stop(): Promise<void> {
    this.started = false;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    const connecting = this.connecting;
    this.connecting = null;
    const connected = await connecting?.catch(() => null);
    await connected?.model.close().catch(() => undefined);
  }

  async publish(events: NewBusEvent[]): Promise<void> {
    if (events.length === 0) return;
    const { publisher } = await this.connection();
    for (const input of events) {
      const event = busEvent(input);
      publisher.publish(this.eventsExchange, event.type, encode(event), {
        persistent: true,
        messageId: event.id,
        contentType: 'application/json',
        timestamp: Math.floor(event.occurredAt.getTime() / 1000),
        headers: { tenantId: event.tenantId },
      });
    }
    // Resolves once the broker has every one of them on disk, which is the
    // point at which "published" means something.
    await publisher.waitForConfirms();
  }

  async signal(events: NewBusEvent[]): Promise<void> {
    if (events.length === 0) return;
    const { publisher } = await this.connection();
    for (const input of events) {
      const event = busEvent(input);
      publisher.publish(this.signalsExchange, event.type, encode(event), { persistent: false, contentType: 'application/json' });
    }
  }

  /** One message per pod, routed by the broker to that pod's broadcast queue alone. */
  async signalTo(batches: AddressedSignals[]): Promise<void> {
    const addressed = batches.filter((batch) => batch.events.length > 0);
    if (addressed.length === 0) return;
    const { publisher } = await this.connection();
    for (const { podId, events } of addressed) {
      const body = Buffer.from(JSON.stringify(events.map((input) => busEvent(input))));
      publisher.publish(this.signalsExchange, addressTo(podId), body, { persistent: false, contentType: 'application/json' });
    }
  }

  // ── connection ─────────────────────────────────────────────────────────

  private connection(): Promise<Connected> {
    if (!this.connecting) {
      this.connecting = this.connect();
      this.connecting.catch((error: unknown) => {
        this.logger.warn(`could not reach RabbitMQ: ${String(error)}`);
        this.connecting = null;
        this.scheduleReconnect();
      });
    }
    return this.connecting;
  }

  private async connect(): Promise<Connected> {
    const model = await amqp.connect(this.options.url);
    model.on('error', (error) => this.logger.warn(`RabbitMQ connection error: ${String(error)}`));
    model.on('close', () => {
      this.connecting = null;
      this.scheduleReconnect();
    });

    const publisher = await model.createConfirmChannel();
    publisher.on('error', (error) => this.logger.warn(`RabbitMQ publish channel error: ${String(error)}`));
    // A channel the broker closed stays closed. Recycling the connection is
    // the one recovery path, and it rebuilds the consumers too.
    publisher.on('close', () => void model.close().catch(() => undefined));
    await publisher.assertExchange(this.eventsExchange, 'topic', { durable: true });
    await publisher.assertExchange(this.signalsExchange, 'topic', { durable: true });

    const connected: Connected = { model, publisher, broadcast: null, consuming: false };
    if (this.started) await this.attach(connected);
    this.reconnectDelayMs = 1_000;
    return connected;
  }

  private async attach(connected: Connected): Promise<void> {
    if (connected.consuming) return;
    connected.consuming = true;
    for (const group of this.groups) await this.consumeGroup(connected.model, group);
    if (this.broadcastTopics.size > 0) await this.bindBroadcast(connected, [...this.broadcastTopics], this.broadcast.publishTopics());
    // A new connection is a new broadcast queue: what went to the old one while it was down is gone.
    if (this.attachedBefore) this.broadcast.resync();
    this.attachedBefore = true;
  }

  private scheduleReconnect(): void {
    if (!this.started || this.reconnectTimer) return;
    const delay = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(delay * 2, 30_000);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connection().catch(() => undefined);
    }, delay);
  }

  // ── groups ─────────────────────────────────────────────────────────────

  private async consumeGroup(model: ChannelModel, subscription: Subscription): Promise<void> {
    const queue = `${this.prefix}.${subscription.name}`;
    const maxAttempts = subscription.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    const channel = await model.createConfirmChannel();
    channel.on('error', (error) => this.logger.warn(`${subscription.name} channel error: ${String(error)}`));
    channel.on('close', () => void model.close().catch(() => undefined));
    await channel.prefetch(subscription.concurrency ?? DEFAULT_CONCURRENCY);
    await channel.assertQueue(queue, { durable: true });
    await channel.assertQueue(`${queue}.dead`, { durable: true });
    for (const topic of subscription.topics) await channel.bindQueue(queue, this.eventsExchange, topic);

    const retryQueues = new Set<string>();
    const retryQueue = async (attempt: number): Promise<string> => {
      const name = `${queue}.retry.${attempt}`;
      if (!retryQueues.has(name)) {
        await channel.assertQueue(name, {
          durable: true,
          arguments: {
            'x-message-ttl': retryDelayMs(attempt),
            'x-dead-letter-exchange': '',
            'x-dead-letter-routing-key': queue,
          },
        });
        retryQueues.add(name);
      }
      return name;
    };

    await channel.consume(queue, (message) => {
      if (!message) return;
      void this.handleGroupMessage(channel, subscription, message, maxAttempts, `${queue}.dead`, retryQueue);
    });
  }

  private async handleGroupMessage(
    channel: ConfirmChannel,
    subscription: Subscription,
    message: ConsumeMessage,
    maxAttempts: number,
    deadQueue: string,
    retryQueue: (attempt: number) => Promise<string>,
  ): Promise<void> {
    const attempt = Number(message.properties.headers?.[ATTEMPT_HEADER] ?? 0) + 1;
    try {
      let event: BusEvent;
      try {
        event = decode(message.content);
      } catch (error) {
        // Nothing will ever parse it; retrying would only delay the dead letter.
        await this.forward(channel, deadQueue, message, attempt, `undecodable: ${String(error)}`);
        channel.ack(message);
        return;
      }
      try {
        await subscription.handle(event, { attempt });
        channel.ack(message);
      } catch (error) {
        const failure = String(error).slice(0, 2_000);
        if (attempt >= maxAttempts) {
          this.logger.warn(`${subscription.name} dead-lettered ${event.type} ${event.id} after ${attempt} attempts: ${failure}`);
          await this.forward(channel, deadQueue, message, attempt, failure);
        } else {
          await this.forward(channel, await retryQueue(attempt), message, attempt, failure);
        }
        channel.ack(message);
      }
    } catch (error) {
      // The retry or dead letter itself did not land. Hand the message back
      // rather than ack something we have not put anywhere.
      this.logger.warn(`${subscription.name} could not reroute a failed message: ${String(error)}`);
      try {
        channel.nack(message, false, true);
      } catch {
        // The channel is gone; the broker redelivers unacked messages anyway.
      }
    }
  }

  private async forward(channel: ConfirmChannel, queue: string, message: ConsumeMessage, attempt: number, error: string): Promise<void> {
    channel.sendToQueue(queue, message.content, {
      ...message.properties,
      persistent: true,
      headers: { ...message.properties.headers, [ATTEMPT_HEADER]: attempt, [ERROR_HEADER]: error },
    });
    await channel.waitForConfirms();
  }

  // ── broadcast ──────────────────────────────────────────────────────────

  /** `signalTopics` on the signals exchange; `publishTopics`, those not `signalsOnly`, on the events exchange too. */
  private async bindBroadcast(connected: Connected, signalTopics: string[], publishTopics: string[]): Promise<void> {
    if (!connected.broadcast) {
      const channel = await connected.model.createConfirmChannel();
      channel.on('error', (error) => this.logger.warn(`broadcast channel error: ${String(error)}`));
      channel.on('close', () => void connected.model.close().catch(() => undefined));
      const { queue } = await channel.assertQueue('', { exclusive: true, autoDelete: true, durable: false });
      await channel.consume(
        queue,
        (message) => {
          if (!message) return;
          try {
            const { routingKey, exchange } = message.fields;
            if (!routingKey.startsWith(ADDRESSED_PREFIX)) {
              void this.broadcast.deliver(decode(message.content), exchange === this.eventsExchange ? 'publish' : 'signal');
              return;
            }
            // A `#` broadcast topic would bind every pod's address too.
            if (routingKey !== addressTo(this.podId)) return;
            for (const event of decodeAll(message.content)) void this.broadcast.deliver(event, 'signal');
          } catch (error) {
            this.logger.warn(`dropped an undecodable broadcast: ${String(error)}`);
          }
        },
        { noAck: true },
      );
      await channel.bindQueue(queue, this.signalsExchange, addressTo(this.podId));
      connected.broadcast = { channel, queue };
    }
    const { channel, queue } = connected.broadcast;
    for (const topic of publishTopics) await channel.bindQueue(queue, this.eventsExchange, topic);
    for (const topic of signalTopics) await channel.bindQueue(queue, this.signalsExchange, topic);
  }
}

function encode(event: BusEvent): Buffer {
  return Buffer.from(JSON.stringify(event));
}

function decode(content: Buffer): BusEvent {
  const raw = JSON.parse(content.toString('utf8')) as BusEvent & { occurredAt: string };
  return { ...raw, occurredAt: new Date(raw.occurredAt) };
}

function decodeAll(content: Buffer): BusEvent[] {
  const raw = JSON.parse(content.toString('utf8')) as (BusEvent & { occurredAt: string })[];
  return raw.map((event) => ({ ...event, occurredAt: new Date(event.occurredAt) }));
}

/** Signal types are dotted words (`stream.appended`), so this prefix cannot collide with one. */
const ADDRESSED_PREFIX = 'to.';

function addressTo(podId: string): string {
  return `${ADDRESSED_PREFIX}${podId}`;
}

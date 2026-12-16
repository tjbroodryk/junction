import { Logger } from '@nestjs/common';
import amqp, { type ChannelModel } from 'amqplib';
import type { LivenessEvents, RegisteredPod, PodLiveness } from '../../application/liveness.js';

/** Where the event exchange plugin publishes broker events. */
const EVENT_EXCHANGE = 'amq.rabbitmq.event';

export interface RabbitMqPodLivenessOptions {
  url: string;
  prefix?: string;
}

/**
 * Liveness from an exclusive RabbitMQ queue.
 *
 * Each pod declares `<prefix>.pod.<id>`, exclusive to its connection.
 * The broker deletes an exclusive queue when the connection that owns it
 * closes, however it closes, so a pod is alive exactly while its queue
 * exists. Another pod checks with a passive declare.
 *
 * With the `rabbitmq_event_exchange` plugin, the broker also publishes
 * `queue.deleted` the moment that happens, and every pod hears about it
 * at once instead of on its next check. Without the plugin the checks alone
 * do the job, a couple of seconds later.
 */
export class RabbitMqPodLiveness implements PodLiveness {
  readonly kind = 'rabbitmq';
  readonly watches = true;
  private readonly logger = new Logger(RabbitMqPodLiveness.name);
  private readonly prefix: string;
  private model: ChannelModel | null = null;
  private stopping = false;
  private reconnectDelayMs = 1_000;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly options: RabbitMqPodLivenessOptions) {
    this.prefix = options.prefix ?? 'junction';
  }

  queueOf(podId: string): string {
    return `${this.prefix}.pod.${podId}`;
  }

  async start(podId: string, events: LivenessEvents): Promise<Record<string, unknown>> {
    this.stopping = false;
    await this.close();
    const model = await amqp.connect(this.options.url, { clientProperties: { connection_name: `junction liveness ${podId}` } });
    model.on('error', (error) => this.logger.warn(`liveness connection error: ${String(error)}`));
    try {
      const channel = await model.createChannel();
      const queue = this.queueOf(podId);
      await channel.assertQueue(queue, { exclusive: true, autoDelete: true, durable: false });
      await this.listen(model, events);
      model.on('close', () => this.dropped(model, podId, events));
      this.model = model;
      this.reconnectDelayMs = 1_000;
      return { queue };
    } catch (error) {
      await model.close().catch(() => undefined);
      throw error;
    }
  }

  async departed(pods: readonly RegisteredPod[]): Promise<string[]> {
    const model = this.model;
    // Not connected: no way to tell, and "cannot tell" is not "gone".
    if (!model) return [];
    const gone: string[] = [];
    for (const pod of pods) {
      // A passive declare of a missing queue is a 404 that closes the
      // channel, so each check gets a channel of its own.
      const channel = await model.createChannel();
      channel.on('error', () => undefined);
      try {
        await channel.checkQueue(this.queueOf(pod.id));
        await channel.close();
      } catch (error) {
        if (isNotFound(error)) gone.push(pod.id);
      }
    }
    return gone;
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    await this.close();
  }

  /** `queue.deleted` for any pod queue under this prefix, when the plugin is there. */
  private async listen(model: ChannelModel, events: LivenessEvents): Promise<void> {
    const channel = await model.createChannel();
    channel.on('error', () => undefined);
    try {
      await channel.checkExchange(EVENT_EXCHANGE);
    } catch {
      this.logger.log(`${EVENT_EXCHANGE} is not there (rabbitmq_event_exchange is off): finding gone pods by checking alone`);
      return;
    }
    const { queue } = await channel.assertQueue('', { exclusive: true, autoDelete: true, durable: false });
    await channel.bindQueue(queue, EVENT_EXCHANGE, 'queue.deleted');
    const podQueue = `${this.prefix}.pod.`;
    await channel.consume(
      queue,
      (message) => {
        const name = message?.properties.headers?.name;
        if (typeof name === 'string' && name.startsWith(podQueue)) events.departed(name.slice(podQueue.length));
      },
      { noAck: true },
    );
  }

  private async close(): Promise<void> {
    const model = this.model;
    this.model = null;
    await model?.close().catch(() => undefined);
  }

  /** The connection closed under us, and the broker deleted our queue with it. */
  private dropped(model: ChannelModel, podId: string, events: LivenessEvents): void {
    if (this.stopping || this.model !== model) return;
    this.model = null;
    events.lost();
    const again = () => {
      this.reconnectTimer = null;
      if (this.stopping) return;
      this.start(podId, events).then(
        (meta) => events.restored(meta),
        (error: unknown) => {
          this.logger.warn(`liveness reconnect failed: ${String(error)}`);
          this.reconnectDelayMs = Math.min(this.reconnectDelayMs * 2, 30_000);
          this.reconnectTimer = setTimeout(again, this.reconnectDelayMs);
        },
      );
    };
    this.reconnectTimer = setTimeout(again, this.reconnectDelayMs);
  }
}

function isNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: number }).code === 404;
}

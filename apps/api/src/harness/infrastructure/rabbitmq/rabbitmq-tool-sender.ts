import { Logger } from '@nestjs/common';
import amqp, { type ChannelModel, type ConfirmChannel } from 'amqplib';
import type { HandedOut, ToolSender } from '../../application/tool-hand-outs.js';
import { toolWorkToWire } from '../../interface/wire.js';

export interface RabbitMqToolSenderOptions {
  url: string;
  prefix?: string;
}

/** Where a queue lives on the broker, every tenant's calls on it together. Workers consume it by this name. */
export function toolQueueName(prefix: string, queue: string): string {
  return `${prefix}.tools.${queue}`;
}

/**
 * The `rabbitmq` transport: each call a persistent message on its queue's
 * durable queue, `<prefix>.tools.<queue>`, routed through the direct
 * exchange `<prefix>.tools`. One queue per queue name, not per tenant: a
 * tenant is a way to segment workloads, as fine as one end user, and a
 * broker queue each would be millions. A worker serves every tenant's calls;
 * the tenant is in each message's headers. It acks once it has resolved it;
 * the broker redelivers what a dead consumer never acked, and the lease
 * covers a message that never got there.
 */
export class RabbitMqToolSender implements Extract<ToolSender, { kind: 'push' }> {
  readonly kind = 'push' as const;
  readonly name = 'rabbitmq';
  private readonly logger = new Logger(RabbitMqToolSender.name);
  private readonly prefix: string;
  private readonly declared = new Set<string>();
  private connecting: Promise<{ model: ChannelModel; channel: ConfirmChannel }> | null = null;

  constructor(private readonly options: RabbitMqToolSenderOptions) {
    this.prefix = options.prefix ?? 'junction';
  }

  private get exchange(): string {
    return `${this.prefix}.tools`;
  }

  async send(tenantId: string, queue: string, calls: readonly HandedOut[]): Promise<void> {
    const { channel } = await this.connection();
    if (!this.declared.has(queue)) {
      const name = toolQueueName(this.prefix, queue);
      await channel.assertQueue(name, { durable: true });
      await channel.bindQueue(name, this.exchange, queue);
      this.declared.add(queue);
    }
    for (const call of calls) {
      const work = toolWorkToWire(call);
      channel.publish(this.exchange, queue, Buffer.from(JSON.stringify(work)), {
        persistent: true,
        contentType: 'application/json',
        messageId: `${call.interrupt.id}#${call.handout}`,
        headers: { tenantId, queue, toolName: String(call.interrupt.payload.toolName) },
      });
    }
    await channel.waitForConfirms();
  }

  async stop(): Promise<void> {
    const connected = await this.connecting?.catch(() => null);
    this.connecting = null;
    await connected?.model.close().catch(() => undefined);
  }

  private connection(): Promise<{ model: ChannelModel; channel: ConfirmChannel }> {
    if (!this.connecting) {
      this.connecting = this.connect();
      this.connecting.catch(() => {
        this.connecting = null;
      });
    }
    return this.connecting;
  }

  private async connect(): Promise<{ model: ChannelModel; channel: ConfirmChannel }> {
    const model = await amqp.connect(this.options.url, { clientProperties: { connection_name: 'junction tool sender' } });
    model.on('error', (error) => this.logger.warn(`RabbitMQ connection error: ${String(error)}`));
    model.on('close', () => {
      this.connecting = null;
      this.declared.clear();
    });
    const channel = await model.createConfirmChannel();
    channel.on('error', (error) => this.logger.warn(`tool sender channel error: ${String(error)}`));
    channel.on('close', () => void model.close().catch(() => undefined));
    await channel.assertExchange(this.exchange, 'direct', { durable: true });
    return { model, channel };
  }
}

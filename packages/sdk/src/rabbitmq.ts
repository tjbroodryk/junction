import amqp from 'amqplib';
import type { ToolWork } from '@junction/shared/v1';
import { handlersOf } from './tools.js';
import { DEFAULT_CONCURRENCY, DEFAULT_LEASE_MS, queuesOf, runWork, type ToolWorker, type WorkerClient, type WorkerOptions } from './workers.js';

export interface RabbitMqWorkerOptions extends WorkerOptions {
  /** The broker the install's `rabbitmq` tool sender publishes to. */
  url: string;
  /** The install's `RABBITMQ_PREFIX`. Default `junction`. */
  prefix?: string;
}

/**
 * Serves queues on a deployment that delivers through RabbitMQ: consumes
 * each `<prefix>.tools.<queue>` directly, every tenant's calls on it, and
 * resolves each through the API as its tenant's, so the client has no
 * `tenant` of its own. Acks once the
 * result is in. A worker that dies unacked has its calls redelivered by the
 * broker. Once a call's tool has run it is never requeued: its result is
 * sent again until it is in (`runWork`), and one that still cannot be is
 * reported and the call left to its lease, so the tool runs again only if
 * no result for it ever lands.
 */
export function serveRabbitMq(client: WorkerClient, options: RabbitMqWorkerOptions): ToolWorker {
  const handlers = handlersOf(options.tools);
  const prefix = options.prefix ?? 'junction';
  const concurrency = Math.max(1, options.concurrency ?? DEFAULT_CONCURRENCY);
  const leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
  const queues = queuesOf(options.queue);
  const report = options.onError ?? ((error: unknown) => console.warn(`junction worker on ${queues.join(', ')}:`, error));
  const stopping = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, stopping.signal]) : stopping.signal;
  const inFlight = new Set<Promise<void>>();

  const serve = async () => {
    const connection = await amqp.connect(options.url, { clientProperties: { connection_name: `junction worker ${queues.join(',')}` } });
    try {
      const channel = await connection.createChannel();
      const exchange = `${prefix}.tools`;
      // Per channel, not per consumer: every queue shares the worker's one `concurrency`.
      await channel.prefetch(concurrency, true);
      // The same declarations the sender makes, so a worker can start first.
      await channel.assertExchange(exchange, 'direct', { durable: true });
      const consumers: string[] = [];
      const onMessage = (message: amqp.ConsumeMessage | null) => {
        if (!message) return;
        const running: Promise<void> = (async () => {
          let work: ToolWork;
          try {
            work = JSON.parse(message.content.toString()) as ToolWork;
          } catch (error) {
            report(error);
            channel.nack(message, false, false);
            return;
          }
          try {
            await runWork(client, work, handlers, { leaseMs, name: options.name, resolveRetryMs: options.resolveRetryMs });
          } catch (error) {
            report(error);
          }
          // Acked either way: requeued, the tool would run again for a result
          // that may yet land or was refused for what it says.
          channel.ack(message);
        })().finally(() => inFlight.delete(running));
        inFlight.add(running);
      };
      for (const queue of queues) {
        const name = `${prefix}.tools.${queue}`;
        await channel.assertQueue(name, { durable: true });
        await channel.bindQueue(name, exchange, queue);
        consumers.push((await channel.consume(name, onMessage)).consumerTag);
      }
      await new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        signal.addEventListener('abort', () => resolve(), { once: true });
        connection.on('close', () => resolve());
      });
      for (const consumerTag of consumers) await channel.cancel(consumerTag).catch(() => undefined);
      await Promise.all(inFlight);
    } finally {
      await connection.close().catch(() => undefined);
    }
  };

  const done = serve();
  return {
    done,
    stop: async () => {
      stopping.abort();
      await done;
    },
  };
}

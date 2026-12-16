import { redisKeys } from '../../../redis-keys.js';
import type { RedisClient } from '../../../redis.module.js';
import type { HandedOut, ToolSender } from '../../application/tool-hand-outs.js';
import { toolWorkToWire } from '../../interface/wire.js';

export interface RedisToolSenderOptions {
  prefix?: string;
}

/** The consumer group every worker on a queue reads through. `@junction/sdk/redis` uses the same. */
export const TOOL_WORKER_GROUP = 'workers';

/** Where a queue lives in Redis, every tenant's calls on it together. Workers read it by this name. */
export function toolStreamName(prefix: string, queue: string): string {
  return redisKeys(prefix).tools(queue);
}

/**
 * The `redis` transport: each call an entry on its queue's stream,
 * `<prefix>:{tools}:<queue>`, which workers read through one consumer group,
 * so Redis spreads the calls across them. One stream per queue name, not per
 * tenant, as with RabbitMQ; the tenant is in each call. A worker acks and
 * deletes an entry once it has resolved it. One that dies holding entries has
 * them taken by another once they go unrenewed, and the lease covers an
 * entry that never got anywhere.
 */
export class RedisToolSender implements Extract<ToolSender, { kind: 'push' }> {
  readonly kind = 'push' as const;
  readonly name = 'redis';
  private readonly prefix: string;
  private readonly declared = new Set<string>();

  constructor(
    private readonly redis: RedisClient,
    options: RedisToolSenderOptions,
  ) {
    this.prefix = options.prefix ?? 'junction';
    // A Redis that lost its data has lost the groups too.
    redis.on('ready', () => this.declared.clear());
  }

  async send(tenantId: string, queue: string, calls: readonly HandedOut[]): Promise<void> {
    const stream = toolStreamName(this.prefix, queue);
    if (!this.declared.has(queue)) {
      // From the start, so calls sent before any worker reads are kept for the first one.
      await this.redis.xgroup('CREATE', stream, TOOL_WORKER_GROUP, '0', 'MKSTREAM').catch((error: unknown) => {
        if (!String(error).includes('BUSYGROUP')) throw error;
      });
      this.declared.add(queue);
    }
    const multi = this.redis.multi();
    for (const call of calls) {
      multi.xadd(stream, '*', 'w', JSON.stringify(toolWorkToWire(call)), 'tenantId', tenantId, 'id', `${call.interrupt.id}#${call.handout}`);
    }
    const results = await multi.exec();
    const failed = results?.find(([error]) => error);
    if (failed?.[0]) throw failed[0];
  }
}

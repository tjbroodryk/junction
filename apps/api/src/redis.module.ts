import { type DynamicModule, Global, Inject, Logger, Module, type OnApplicationShutdown } from '@nestjs/common';
import { Cluster, Redis } from 'ioredis';
import type { RedisConnection } from './backend.js';

/**
 * The process's Redis: one client, built here and injected into every
 * adapter on Redis. One that needs a connection to itself (a blocking read,
 * a subscriber) takes `duplicate()` of it, which is a cluster client again
 * on a cluster.
 */
export type RedisClient = Redis | Cluster;

export const REDIS = Symbol('Redis');

// A command fails after a retry rather than queueing for as long as Redis is
// gone: the step or wake errors and is tried again later.
const COMMAND_OPTIONS = { maxRetriesPerRequest: 1, connectionName: 'junction' };

export function connectRedis(connection: RedisConnection): RedisClient {
  if (!connection.cluster) {
    return new Redis(connection.url, { ...COMMAND_OPTIONS, enableAutoPipelining: true });
  }
  const url = new URL(connection.url);
  const tls = url.protocol === 'rediss:';
  return new Cluster([{ host: url.hostname, port: Number(url.port || 6379) }], {
    enableAutoPipelining: true,
    // ElastiCache's TLS certificates name the hosts, not the IPs a lookup would connect to.
    dnsLookup: (address, callback) => callback(null, address),
    redisOptions: {
      ...COMMAND_OPTIONS,
      username: decodeURIComponent(url.username) || undefined,
      password: decodeURIComponent(url.password) || undefined,
      tls: tls ? {} : undefined,
    },
  });
}

/** A connection of its own on the same server or cluster, for a blocking read or a subscriber. Its owner disconnects it. */
export function duplicateRedis(redis: RedisClient): RedisClient {
  return redis instanceof Cluster ? redis.duplicate() : redis.duplicate();
}

/** `REDIS`, for every module whose adapter resolved to `redis`. Left out of the app when none did. */
@Global()
@Module({})
export class RedisModule implements OnApplicationShutdown {
  constructor(@Inject(REDIS) private readonly redis: RedisClient) {}

  static forRoot(connection: RedisConnection): DynamicModule {
    return {
      module: RedisModule,
      providers: [
        {
          provide: REDIS,
          useFactory: () => {
            const redis = connectRedis(connection);
            const logger = new Logger('Redis');
            redis.on('error', (error: unknown) => logger.warn(`Redis connection error: ${String(error)}`));
            return redis;
          },
        },
      ],
      exports: [REDIS],
    };
  }

  async onApplicationShutdown(): Promise<void> {
    await this.redis.quit().catch(() => this.redis.disconnect());
  }
}

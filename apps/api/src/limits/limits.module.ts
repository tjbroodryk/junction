import { type DynamicModule, Global, Module } from '@nestjs/common';
import { type RedisSettings, chosen, redisFromEnv } from '../backend.js';
import { REDIS, type RedisClient } from '../redis.module.js';
import { JUNCTION_CONFIG, type JunctionConfig } from '../config.js';
import type { Env } from '../env.js';
import { Policies } from './application/policies.js';
import { PolicyCache } from './application/policy-cache.js';
import { POLICY_STORE } from './application/policy-store.js';
import { RATE_LIMIT_STORE } from './application/rate-limit-store.js';
import { RateLimiter } from './application/rate-limiter.js';
import { PostgresPolicyStore } from './infrastructure/postgres/postgres-policy-store.js';
import { PostgresRateLimitStore } from './infrastructure/postgres/postgres-rate-limit-store.js';
import { RedisRateLimitStore } from './infrastructure/redis/redis-rate-limit-store.js';

/**
 * Where the limiter's buckets, the fair queue and the run pauses live
 * (`JUNCTION_STATE_STORE`). One choice for all: with the buckets and the
 * queue in Redis a step's "is anyone queued" and its take are one script,
 * and nothing is gained by splitting them.
 */
export type LimitsStoreConfig = { kind: 'postgres' } | ({ kind: 'redis' } & RedisSettings);

export function limitsStoreConfigFromEnv(env: Env = process.env): LimitsStoreConfig {
  const { value } = chosen(env, 'JUNCTION_STATE_STORE');
  switch (value) {
    case 'postgres':
      return { kind: 'postgres' };
    case 'redis':
      return { kind: 'redis', ...redisFromEnv(env) };
    default:
      throw new Error(`JUNCTION_STATE_STORE must be postgres or redis, not "${value}"`);
  }
}

/** The chosen store, as other modules build their side of it (the harness's fair queue). */
export const LIMITS_BACKEND = Symbol('LimitsBackend');
export type LimitsBackend = { kind: 'postgres' } | { kind: 'redis'; redis: RedisClient; prefix: string };

/**
 * The limiter and its policies, for every context: the harness books steps
 * through it, `/v1/policies` reads what it would decide, and the deployment
 * reconciler writes the policies.
 */
@Global()
@Module({})
export class LimitsModule {
  static forRoot(store: LimitsStoreConfig = { kind: 'postgres' }): DynamicModule {
    return {
      module: LimitsModule,
      providers: [
        store.kind === 'postgres'
          ? { provide: LIMITS_BACKEND, useValue: { kind: 'postgres' } satisfies LimitsBackend }
          : {
              provide: LIMITS_BACKEND,
              inject: [REDIS],
              useFactory: (redis: RedisClient): LimitsBackend => ({ kind: 'redis', redis, prefix: store.prefix }),
            },
        {
          provide: RATE_LIMIT_STORE,
          inject: [LIMITS_BACKEND, PolicyCache, JUNCTION_CONFIG, PostgresRateLimitStore],
          useFactory: (
            backend: LimitsBackend,
            policies: PolicyCache,
            config: JunctionConfig,
            postgres: PostgresRateLimitStore,
          ) =>
            backend.kind === 'redis'
              ? new RedisRateLimitStore(backend.redis, policies, {
                  leaseMs: config.leases.reservationMs,
                  prefix: backend.prefix,
                })
              : postgres,
        },
        PostgresRateLimitStore,
        RateLimiter,
        { provide: POLICY_STORE, useClass: PostgresPolicyStore },
        PolicyCache,
        Policies,
      ],
      exports: [LIMITS_BACKEND, RateLimiter, POLICY_STORE, PolicyCache, Policies],
    };
  }
}

import { describe, expect, test } from 'bun:test';
import { backendWarnings, redisConnectionFromEnv, resolvedBackend } from '../../src/backend.js';
import { eventBusTransportConfigFromEnv } from '../../src/event-bus/event-bus.module.js';
import { harnessRuntimeFromEnv } from '../../src/harness/harness.module.js';
import { limitsStoreConfigFromEnv } from '../../src/limits/limits.module.js';

describe('JUNCTION_BACKEND', () => {
  test('unset, everything is what it was before there was one', () => {
    expect(resolvedBackend({})).toEqual({
      JUNCTION_SCHEDULER: 'local',
      JUNCTION_LIVENESS: 'postgres',
      JUNCTION_EVENT_BUS: 'postgres',
      JUNCTION_TOOL_TRANSPORT: 'pull',
      JUNCTION_STATE_STORE: 'postgres',
      DATABASE_POOLER: 'none',
    });
  });

  test('postgres-pooled holds no session anywhere', () => {
    const env = { JUNCTION_BACKEND: 'postgres-pooled' };
    expect(resolvedBackend(env)).toEqual({
      JUNCTION_SCHEDULER: 'push',
      JUNCTION_LIVENESS: 'heartbeat',
      JUNCTION_EVENT_BUS: 'postgres-poll',
      JUNCTION_TOOL_TRANSPORT: 'pull',
      JUNCTION_STATE_STORE: 'postgres',
      DATABASE_POOLER: 'transaction',
    });
    expect(backendWarnings({ ...env, DATABASE_URL: 'postgres://u:p@junction.proxy-abc123.eu-west-1.rds.amazonaws.com:5432/junction' })).toEqual([]);
    expect(() => harnessRuntimeFromEnv(env)).toThrow('JUNCTION_BACKEND=postgres-pooled needs JUNCTION_INTERNAL_TOKEN');
    const runtime = harnessRuntimeFromEnv({ ...env, JUNCTION_INTERNAL_TOKEN: 't', JUNCTION_PUSH_DELIVERY: 'direct', JUNCTION_PUSH_TARGET: 'http://junction-internal/v1/internal/wake' });
    expect(runtime.scheduler).toMatchObject({ kind: 'push', sender: { kind: 'http', delivery: 'direct' } });
    expect(runtime.liveness).toEqual({ kind: 'heartbeat', ttlMs: 8_000 });
  });

  test('redis puts every transport on Redis, and each parser builds it', () => {
    const env = { JUNCTION_BACKEND: 'redis', REDIS_URL: 'redis://r:6379', REDIS_PREFIX: 'p' };
    const runtime = harnessRuntimeFromEnv(env);
    expect(runtime.scheduler).toMatchObject({ kind: 'redis', prefix: 'p' });
    expect(runtime.liveness).toMatchObject({ kind: 'redis' });
    expect(runtime.toolTransport).toMatchObject({ transport: 'redis' });
    expect(eventBusTransportConfigFromEnv(env)).toMatchObject({ kind: 'redis' });
    expect(limitsStoreConfigFromEnv(env)).toMatchObject({ kind: 'redis' });
    expect(redisConnectionFromEnv(env)).toEqual({ url: 'redis://r:6379', cluster: false });
  });

  test('one Redis client for the process, made only when an adapter is on Redis, and a cluster client on REDIS_CLUSTER=on', () => {
    expect(redisConnectionFromEnv({ REDIS_URL: 'redis://r' })).toBeNull();
    expect(redisConnectionFromEnv({ JUNCTION_STATE_STORE: 'redis', REDIS_URL: 'rediss://r', REDIS_CLUSTER: 'on' })).toEqual({ url: 'rediss://r', cluster: true });
    expect(() => redisConnectionFromEnv({ JUNCTION_STATE_STORE: 'redis', REDIS_URL: 'redis://r', REDIS_CLUSTER: 'yes' })).toThrow('REDIS_CLUSTER is "yes"; it is on or off');
  });

  test('a setting of its own wins over the backend', () => {
    const env = { JUNCTION_BACKEND: 'push', JUNCTION_INTERNAL_TOKEN: 't', JUNCTION_PUSH_SENDER: 'lambda', JUNCTION_PUSH_TARGET: 'w', JUNCTION_EVENT_BUS: 'redis', JUNCTION_STATE_STORE: 'redis', REDIS_URL: 'redis://r' };
    expect(resolvedBackend(env)).toEqual({
      JUNCTION_SCHEDULER: 'push',
      JUNCTION_LIVENESS: 'lease',
      JUNCTION_EVENT_BUS: 'redis',
      JUNCTION_TOOL_TRANSPORT: 'pull',
      JUNCTION_STATE_STORE: 'redis',
      DATABASE_POOLER: 'none',
    });
    expect(harnessRuntimeFromEnv(env).scheduler).toMatchObject({ kind: 'push', sender: { kind: 'lambda' } });
  });

  test('a missing URL names what was set to need it', () => {
    expect(() => redisConnectionFromEnv({ JUNCTION_BACKEND: 'redis' })).toThrow('JUNCTION_BACKEND=redis needs REDIS_URL');
    expect(() => redisConnectionFromEnv({ JUNCTION_LIVENESS: 'redis' })).toThrow('JUNCTION_LIVENESS=redis needs REDIS_URL');
    expect(() => harnessRuntimeFromEnv({ JUNCTION_SCHEDULER: 'rabbitmq' })).toThrow('JUNCTION_SCHEDULER=rabbitmq needs RABBITMQ_URL');
    expect(() => harnessRuntimeFromEnv({ JUNCTION_BACKEND: 'kafka' })).toThrow('JUNCTION_BACKEND must be postgres, redis, rabbitmq, push, postgres-pooled, not "kafka"');
  });

  test('session-holding adapters behind a pooler, and the memory bus in production, are warned about', () => {
    const pooled = { DATABASE_URL: 'postgres://u:p@db-pooler.example.com:5432/x' };
    expect(backendWarnings(pooled)).toHaveLength(3);
    expect(backendWarnings(pooled)[0]).toContain('JUNCTION_BACKEND=postgres-pooled');
    expect(backendWarnings({ ...pooled, JUNCTION_BACKEND: 'redis', REDIS_URL: 'redis://r', DATABASE_POOLER: 'transaction' })).toEqual([]);
    expect(backendWarnings({ DATABASE_URL: 'postgres://u:p@db:6432/x', JUNCTION_LIVENESS: 'lease', DATABASE_POOLER: 'transaction' })).toHaveLength(1);
    expect(backendWarnings({ DATABASE_URL: 'postgres://u:p@junction.proxy-abc123.eu-west-1.rds.amazonaws.com/x' })).toHaveLength(3);
    expect(backendWarnings({ JUNCTION_EVENT_BUS: 'memory', NODE_ENV: 'production' })).toHaveLength(1);
    expect(backendWarnings({ DATABASE_URL: 'postgres://u:p@localhost:5433/x' })).toEqual([]);
  });
});

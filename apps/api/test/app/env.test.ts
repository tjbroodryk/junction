import { describe, expect, test } from 'bun:test';
import { junctionConfigFromEnv } from '../../src/config.js';
import { commaList, nonNegative, onOff, oneOf, optionalPositive, positive, readEnv, required, text } from '../../src/env.js';
import { harnessRuntimeFromEnv } from '../../src/harness/harness.module.js';
import { DEFAULT_LEASES, leasesFromEnv } from '../../src/leases.js';
import { SERVICE_KEY } from '../support/service.js';

describe('reading the environment', () => {
  const shape = {
    N: positive(5),
    Z: nonNegative(0),
    O: optionalPositive(),
    B: onOff(true),
    E: oneOf(['a', 'b'], 'a'),
    L: commaList(),
    T: text(),
    R: required('is not set; it matters'),
  };

  test('unset or blank is the default', () => {
    expect(readEnv(shape, { R: 'x', N: '', B: '  ', L: '' })).toEqual({ N: 5, Z: 0, O: null, B: true, E: 'a', L: [], T: undefined, R: 'x' });
  });

  test('a value is trimmed and checked', () => {
    expect(readEnv(shape, { R: ' x ', N: ' 7 ', Z: '0', O: '3', B: 'off', E: 'b', L: ' a, ,b ', T: ' t ' })).toEqual({
      N: 7,
      Z: 0,
      O: 3,
      B: false,
      E: 'b',
      L: ['a', 'b'],
      T: 't',
      R: 'x',
    });
  });

  test('a value that does not parse refuses the boot naming the variable', () => {
    expect(() => readEnv(shape, { R: 'x', N: 'ten' })).toThrow('N is "ten"; it is a number greater than zero');
    expect(() => readEnv(shape, { R: 'x', N: '0' })).toThrow('N is "0"');
    expect(() => readEnv(shape, { R: 'x', Z: '-1' })).toThrow('Z is "-1"; it is a number zero or more');
    expect(() => readEnv(shape, { R: 'x', B: 'true' })).toThrow('B is "true"; it is on or off');
    expect(() => readEnv(shape, { R: 'x', E: 'c' })).toThrow('E must be a, b, not "c"');
    expect(() => readEnv(shape, {})).toThrow('R is not set; it matters');
  });

  test('every failure is named at once', () => {
    expect(() => readEnv(shape, { N: 'x', B: 'y' })).toThrow(/N is "x"[\s\S]*B is "y"[\s\S]*R is not set/);
  });
});

describe('the service configuration', () => {
  const base = { JUNCTION_API_KEY: SERVICE_KEY, DATABASE_URL: 'postgres://x' };

  test('reads the database and the leases into the config', () => {
    const config = junctionConfigFromEnv({ ...base, DATABASE_POOL_MAX: '20', DATABASE_SYNCHRONOUS_COMMIT: 'on', JUNCTION_RESERVATION_LEASE_MS: '1000' });
    expect(config.database).toEqual({ url: 'postgres://x', poolMax: 20, synchronousCommit: 'on', pooler: 'none' });
    expect(config.leases).toEqual({ ...DEFAULT_LEASES, reservationMs: 1000 });
    expect(junctionConfigFromEnv(base).database).toEqual({ url: 'postgres://x', poolMax: 10, synchronousCommit: 'off', pooler: 'none' });
    expect(junctionConfigFromEnv({ ...base, JUNCTION_BACKEND: 'postgres-pooled' }).database.pooler).toBe('transaction');
    expect(() => junctionConfigFromEnv({ ...base, DATABASE_POOLER: 'session' })).toThrow('DATABASE_POOLER must be none or transaction');
  });

  test('refuses a pool size or a commit setting that does not parse', () => {
    expect(() => junctionConfigFromEnv({ ...base, DATABASE_POOL_MAX: 'ten' })).toThrow('DATABASE_POOL_MAX is "ten"');
    expect(() => junctionConfigFromEnv({ ...base, DATABASE_SYNCHRONOUS_COMMIT: 'true' })).toThrow('DATABASE_SYNCHRONOUS_COMMIT is "true"; it is on or off');
    expect(() => junctionConfigFromEnv({ JUNCTION_API_KEY: SERVICE_KEY })).toThrow('DATABASE_URL is not set');
    expect(() => junctionConfigFromEnv({ DATABASE_URL: 'postgres://x' })).toThrow('JUNCTION_API_KEY is not set');
    expect(() => junctionConfigFromEnv({ ...base, JUNCTION_API_KEY: 'short' })).toThrow('JUNCTION_API_KEY is shorter than 32');
    expect(() => junctionConfigFromEnv({ ...base, JUNCTION_VAULT: 'file' })).toThrow('JUNCTION_VAULT must be memory, postgres, kms, not "file"');
  });

  test('the leases are one setting each, read by the harness too', () => {
    const env = { JUNCTION_RUN_LEASE_MS: '20000', JUNCTION_FRAME_LEASE_MS: '30000', JUNCTION_TOOL_LEASE_MS: '40000' };
    expect(leasesFromEnv(env)).toEqual({ runMs: 20000, frameMs: 30000, toolMs: 40000, reservationMs: DEFAULT_LEASES.reservationMs });
    const runtime = harnessRuntimeFromEnv(env);
    expect(runtime.timing).toMatchObject({ runLeaseMs: 20000, frameLeaseMs: 30000 });
    expect(runtime.toolTransport.leaseMs).toBe(40000);
  });

  test('the harness refuses what it cannot read, and the push target is one setting', () => {
    expect(() => harnessRuntimeFromEnv({ JUNCTION_SCHEDULER_CONCURRENCY: 'many' })).toThrow('JUNCTION_SCHEDULER_CONCURRENCY is "many"');
    expect(() => harnessRuntimeFromEnv({ JUNCTION_DELIVER_ON_REQUESTS: 'false' })).toThrow('JUNCTION_DELIVER_ON_REQUESTS is "false"; it is on or off');
    expect(() => harnessRuntimeFromEnv({ JUNCTION_SCHEDULER: 'push', JUNCTION_INTERNAL_TOKEN: 't', JUNCTION_PUSH_DELIVERY: 'later', JUNCTION_PUSH_TARGET: 'http://x' })).toThrow('JUNCTION_PUSH_DELIVERY must be queue, direct, not "later"');
    expect(() => harnessRuntimeFromEnv({ JUNCTION_SCHEDULER: 'push', JUNCTION_INTERNAL_TOKEN: 't' })).toThrow('JUNCTION_SCHEDULER=push with JUNCTION_PUSH_SENDER=http needs JUNCTION_PUSH_TARGET');
    const lambda = harnessRuntimeFromEnv({ JUNCTION_SCHEDULER: 'push', JUNCTION_INTERNAL_TOKEN: 't', JUNCTION_PUSH_SENDER: 'lambda', JUNCTION_PUSH_TARGET: 'junction-advance:live' });
    expect(lambda.scheduler).toMatchObject({ kind: 'push', sender: { kind: 'lambda', advanceFunction: 'junction-advance:live' } });
    const tasks = harnessRuntimeFromEnv({ JUNCTION_SCHEDULER: 'push', JUNCTION_INTERNAL_TOKEN: 't', JUNCTION_PUSH_SENDER: 'cloud-tasks', JUNCTION_PUSH_TARGET: 'https://x/v1/internal/wake', JUNCTION_CLOUD_TASKS_QUEUE: 'q' });
    expect(tasks.scheduler).toMatchObject({ sender: { kind: 'cloud-tasks', targetUrl: 'https://x/v1/internal/wake', queue: 'q' } });
  });

  test('redis and rabbitmq connections are read once, with one default prefix', () => {
    const runtime = harnessRuntimeFromEnv({ JUNCTION_BACKEND: 'rabbitmq', RABBITMQ_URL: 'amqp://r' });
    expect(runtime.scheduler).toMatchObject({ kind: 'rabbitmq', url: 'amqp://r', prefix: 'junction' });
    expect(runtime.liveness).toMatchObject({ kind: 'rabbitmq', url: 'amqp://r', prefix: 'junction' });
    expect(runtime.toolTransport).toMatchObject({ transport: 'rabbitmq', url: 'amqp://r', prefix: 'junction' });
  });
});

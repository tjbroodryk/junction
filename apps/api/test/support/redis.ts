import { Cluster } from 'ioredis';
import type { RedisConnection } from '../../src/backend.js';
import { connectRedis, type RedisClient } from '../../src/redis.module.js';

/**
 * The suite's Redis, from the compose file like its Postgres. A database of
 * its own (15), since tests start by clearing it. `TEST_REDIS_CLUSTER=on`
 * runs the same tests against a cluster (the compose file's
 * `redis-cluster`), which has only database 0.
 */
export const TEST_REDIS_URL = process.env.TEST_REDIS_URL ?? 'redis://localhost:6380/15';
export const TEST_REDIS: RedisConnection = { url: TEST_REDIS_URL, cluster: process.env.TEST_REDIS_CLUSTER === 'on' };

/** For `AppModule.forRoot`'s environment. */
export const TEST_REDIS_ENV = { REDIS_URL: TEST_REDIS_URL, REDIS_CLUSTER: TEST_REDIS.cluster ? 'on' : 'off' };

let client: RedisClient | null = null;

export function testRedis(): RedisClient {
  client ??= connectRedis(TEST_REDIS);
  return client;
}

export async function closeTestRedis(): Promise<void> {
  client?.disconnect();
  client = null;
}

/** The servers holding keys: every primary of a cluster, once it has found them. */
async function servers(): Promise<RedisClient[]> {
  const redis = testRedis();
  if (!(redis instanceof Cluster)) {
    return [redis];
  }
  if (redis.status !== 'ready') {
    await new Promise((resolve) => redis.once('ready', resolve));
  }
  return redis.nodes('master');
}

/** `KEYS` across every primary; on a cluster one `KEYS` sees one shard. */
export async function testKeys(pattern: string): Promise<string[]> {
  return (await Promise.all((await servers()).map((server) => server.keys(pattern)))).flat();
}

/** Deletes what matches, a key at a time, since a cluster refuses one `DEL` across slots. */
export async function deleteTestKeys(pattern: string): Promise<void> {
  const keys = await testKeys(pattern);
  await Promise.all(keys.map((key) => testRedis().unlink(key)));
}

/** Empties the suite's database, or every shard of a cluster. */
export async function flushTestRedis(): Promise<void> {
  await Promise.all((await servers()).map((server) => server.flushdb()));
}

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import 'reflect-metadata';
import { createServer } from 'node:net';
import type { INestApplication } from '@nestjs/common';
import type { RunDetail } from '@junction/shared/v1';
import { TEST_URL, closeTestPool, truncateAll } from '../support/database.js';
import { TEST_REDIS_ENV, closeTestRedis, deleteTestKeys, testKeys } from '../support/redis.js';
import { SERVICE_KEY, serviceHeaders } from '../support/service.js';

const PREFIX = `test_${crypto.randomUUID().slice(0, 8)}`;
const ENV = {
  JUNCTION_SCHEDULER: 'redis',
  JUNCTION_LIVENESS: 'redis',
  JUNCTION_EVENT_BUS: 'redis',
  JUNCTION_STATE_STORE: 'redis',
  ...TEST_REDIS_ENV,
  REDIS_PREFIX: PREFIX,
};

const freePort = () =>
  new Promise<number>((resolve) => {
    const server = createServer().listen(0, () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });

/**
 * Postgres and Redis and nothing else: wakes, liveness, the bus and the
 * limits all on Redis, across two pods that share it.
 */
describe('a deployment on Postgres and Redis alone', () => {
  const apps: INestApplication[] = [];
  const bases: string[] = [];

  beforeAll(async () => {
    await truncateAll();
    Object.assign(process.env, {
      ...ENV,
      DATABASE_URL: TEST_URL,
      JUNCTION_API_KEY: SERVICE_KEY,
      JUNCTION_DEPLOYMENT_CONFIG: JSON.stringify({ version: 1, platform: { offeredModels: ['synthetic-fast'] } }),
    });
    const { NestFactory } = await import('@nestjs/core');
    const { AppModule } = await import('../../src/app.module.js');
    for (let i = 0; i < 2; i += 1) {
      const port = await freePort();
      const app = await NestFactory.create(AppModule.forRoot(), { logger: false });
      app.setGlobalPrefix('v1');
      await app.listen(port);
      apps.push(app);
      bases.push(`http://localhost:${port}`);
    }
  });

  afterAll(async () => {
    for (const app of apps) await app.close();
    for (const name of [...Object.keys(ENV), 'JUNCTION_DEPLOYMENT_CONFIG']) delete process.env[name];
    await deleteTestKeys(`${PREFIX}:*`);
    await closeTestRedis();
    await closeTestPool();
  });

  test('runs started on either pod are advanced to the end', async () => {
    const [a = '', b = ''] = bases;
    const start = async (base: string) =>
      (await (
        await fetch(`${base}/v1/runs`, {
          method: 'POST',
          headers: serviceHeaders('redis'),
          body: JSON.stringify({ definition: { kind: 'agent', name: 'agent', model: 'synthetic-fast' }, input: { prompt: 'hello' } }),
        })
      ).json()) as RunDetail;
    const started = await Promise.all([start(a), start(b), start(a), start(b)]);

    const end = Date.now() + 15_000;
    let runs: RunDetail[] = started;
    while (runs.some((run) => run.status !== 'completed' && run.status !== 'failed') && Date.now() < end) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      // Read from the other pod than the one that started it.
      runs = await Promise.all(
        started.map(async (run, i) => (await (await fetch(`${bases[(i + 1) % 2]}/v1/runs/${run.id}`, { headers: serviceHeaders('redis') })).json()) as RunDetail),
      );
    }
    expect(runs.map((run) => run.status)).toEqual(['completed', 'completed', 'completed', 'completed']);
  }, 20_000);

  test('every pod is registered as alive through Redis', async () => {
    const keys = await testKeys(`${PREFIX}:{pod}:*`);
    expect(keys).toHaveLength(2);
  });
});

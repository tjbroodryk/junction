import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import 'reflect-metadata';
import { createServer } from 'node:net';
import type { INestApplication } from '@nestjs/common';
import type { RunDetail } from '@junction/shared/v1';
import { TEST_URL, closeTestPool, testPool, truncateAll } from '../support/database.js';
import { SERVICE_KEY, serviceHeaders } from '../support/service.js';

const TOKEN = 'internal-test-token';

const freePort = () =>
  new Promise<number>((resolve) => {
    const server = createServer().listen(0, () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });

/**
 * The push scheduler end to end in one pod: wakes go into the outbox,
 * the always-on dispatcher sends each to `/v1/internal/wake` over HTTP,
 * which is this same app, and the run completes.
 */
describe('a deployment that takes its work pushed over HTTP', () => {
  let app: INestApplication;
  let base = '';

  const internal = (path: string, body: unknown, token: string | null = TOKEN) =>
    fetch(`${base}/v1/internal/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { 'x-junction-token': token } : {}) },
      body: JSON.stringify(body),
    });

  beforeAll(async () => {
    await truncateAll();
    const port = await freePort();
    Object.assign(process.env, {
      DATABASE_URL: TEST_URL,
      JUNCTION_SCHEDULER: 'push',
      JUNCTION_PUSH_SENDER: 'http',
      JUNCTION_PUSH_TARGET: `http://localhost:${port}/v1/internal/wake`,
      JUNCTION_PUSH_DELIVERY: 'direct',
      JUNCTION_INTERNAL_TOKEN: TOKEN,
      JUNCTION_REQUEST_DEADLINE_MS: '300000',
      JUNCTION_EVENT_BUS: 'memory',
      JUNCTION_LIVENESS: 'lease',
      JUNCTION_API_KEY: SERVICE_KEY,
      JUNCTION_DEPLOYMENT_CONFIG: JSON.stringify({ version: 1, platform: { offeredModels: ['synthetic-fast'] } }),
    });
    const { NestFactory } = await import('@nestjs/core');
    const { AppModule } = await import('../../src/app.module.js');
    // What `--http --dispatcher` builds.
    app = await NestFactory.create(AppModule.forRoot({ roles: { http: true, dispatcher: true } }), { logger: false });
    app.setGlobalPrefix('v1');
    await app.listen(port);
    base = `http://localhost:${port}`;
  });

  afterAll(async () => {
    await app?.close();
    for (const name of ['JUNCTION_SCHEDULER', 'JUNCTION_PUSH_SENDER', 'JUNCTION_PUSH_TARGET', 'JUNCTION_PUSH_DELIVERY', 'JUNCTION_INTERNAL_TOKEN', 'JUNCTION_REQUEST_DEADLINE_MS', 'JUNCTION_LIVENESS', 'JUNCTION_DEPLOYMENT_CONFIG']) {
      delete process.env[name];
    }
    await closeTestPool();
  });

  test('a run started over the API is advanced to the end by pushed wakes', async () => {
    const started = (await (
      await fetch(`${base}/v1/runs`, {
        method: 'POST',
        headers: serviceHeaders('push'),
        body: JSON.stringify({ definition: { kind: 'agent', name: 'agent', model: 'synthetic-fast' }, input: { prompt: 'hello' } }),
      })
    ).json()) as RunDetail;

    let run = started;
    const end = Date.now() + 15_000;
    while (run.status !== 'completed' && run.status !== 'failed' && Date.now() < end) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      run = (await (await fetch(`${base}/v1/runs/${started.id}`, { headers: serviceHeaders('push') })).json()) as RunDetail;
    }
    expect(run.status).toBe('completed');
    const { rows } = await testPool().query('SELECT count(*)::int AS n FROM scheduled_wake');
    expect(rows[0].n).toBe(0);
  }, 20_000);

  test('internal routes want the token, from the header or the body', async () => {
    expect((await internal('sweep', {}, null)).status).toBe(401);
    expect((await internal('sweep', {}, 'wrong')).status).toBe(401);
    expect((await internal('sweep', {})).status).toBe(200);
    expect((await internal('wake', { kind: 'sweep', token: TOKEN }, null)).status).toBe(200);
  });

  test('a body that is no wake is a 400', async () => {
    expect((await internal('wake', { kind: 'nothing' })).status).toBe(400);
  });

  test('an advance whose deadline leaves no room for a step is refused, not spun on', async () => {
    const response = await fetch(`${base}/v1/internal/advance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-junction-token': TOKEN, 'x-junction-deadline': String(Date.now() + 10_000) },
      body: JSON.stringify({ runId: 'run_x' }),
    });
    expect(response.status).toBe(400);
  });

  test('push wants a token, and a request deadline longer than the advance budget', async () => {
    const { harnessRuntimeFromEnv } = await import('../../src/harness/harness.module.js');
    const env = { JUNCTION_SCHEDULER: 'push', JUNCTION_PUSH_TARGET: 'http://x' };
    expect(() => harnessRuntimeFromEnv(env)).toThrow('JUNCTION_INTERNAL_TOKEN');
    expect(() => harnessRuntimeFromEnv({ ...env, JUNCTION_INTERNAL_TOKEN: 't', JUNCTION_REQUEST_DEADLINE_MS: '60000' })).toThrow('JUNCTION_ADVANCE_BUDGET_MS');
    expect(harnessRuntimeFromEnv({ ...env, JUNCTION_INTERNAL_TOKEN: 't' }).scheduler).toMatchObject({ kind: 'push', deliverOnRequests: true });
    expect(harnessRuntimeFromEnv({ ...env, JUNCTION_INTERNAL_TOKEN: 't', JUNCTION_PUSH_DELIVERY: 'direct' }).scheduler).toMatchObject({ runWakeDispatcher: false, deliverOnRequests: false });
  });

  test('the service key is not an internal token', async () => {
    const response = await fetch(`${base}/v1/internal/sweep`, { method: 'POST', headers: serviceHeaders(), body: '{}' });
    expect(response.status).toBe(401);
  });
});

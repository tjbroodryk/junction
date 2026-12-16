import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import type { RunGroupSummary, StartRunsResult, WorkflowDefinition, WorkflowNode } from '@junction/shared/v1';
import { START_BATCH_MAX } from '@junction/shared/v1';
import { Junction, workflow } from '@junction/sdk';
import { z } from 'zod';
import { TEST_URL, closeTestPool, truncateAll } from '../support/database.js';
import { SERVICE_KEY, serviceHeaders } from '../support/service.js';

const TENANT = 'batches';

/** Echoes its input: a run that finishes on its own. */
const echo: WorkflowDefinition = {
  kind: 'workflow',
  schemaVersion: 1,
  name: 'echo',
  inputSchema: { type: 'object' },
  nodes: [{ id: 'v', type: 'value', value: { $expr: 'input.n' } } as WorkflowNode],
  output: { n: { $expr: 'nodes.v.output' } },
};

/** `POST /v1/runs/batch` over HTTP, against the test database. */
describe('starting runs in a batch', () => {
  let app: INestApplication;
  let base = '';

  const call = async <T>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> => {
    const response = await fetch(`${base}/v1${path}`, {
      method,
      headers: serviceHeaders(TENANT),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: (text ? JSON.parse(text) : undefined) as T };
  };

  beforeAll(async () => {
    await truncateAll();
    Object.assign(process.env, {
      DATABASE_URL: TEST_URL,
      JUNCTION_SCHEDULER: 'local',
      JUNCTION_EVENT_BUS: 'memory',
      JUNCTION_API_KEY: SERVICE_KEY,
    });
    const { NestFactory } = await import('@nestjs/core');
    const { AppModule } = await import('../../src/app.module.js');
    app = await NestFactory.create(AppModule.forRoot(), { logger: false });
    app.setGlobalPrefix('v1');
    await app.listen(0);
    base = (await app.getUrl()).replace('[::1]', 'localhost');
  });

  afterAll(async () => {
    await app?.close();
    await closeTestPool();
  });

  test('every run in the order sent, each its own input, under the group, and each runs', async () => {
    const { status, body } = await call<StartRunsResult>('POST', '/runs/batch', {
      definition: echo,
      groupKey: 'nightly',
      runs: [1, 2, 3].map((n) => ({ input: { n }, idempotencyKey: `nightly:${n}` })),
    });
    expect(status).toBe(201);
    expect(body.runs.map(({ run, created }) => [run.groupKey, created])).toEqual([
      ['nightly', true],
      ['nightly', true],
      ['nightly', true],
    ]);
    const client = new Junction({ apiKey: SERVICE_KEY, baseUrl: base }).tenant(TENANT);
    const outputs = await Promise.all(body.runs.map(async ({ run }) => (await client.runs.follow(run.id)).output));
    expect(outputs).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }]);
    expect((await call<RunGroupSummary>('GET', '/run-groups/nightly')).body.total).toBe(3);
  });

  test('sent again with the same keys it starts nothing twice, and a key in it already used by a single start is that run', async () => {
    const single = (await call<{ id: string }>('POST', '/runs', { definition: echo, input: { n: 1 }, idempotencyKey: 'again:1' })).body;
    const runs = [1, 2].map((n) => ({ input: { n }, idempotencyKey: `again:${n}` }));
    const first = (await call<StartRunsResult>('POST', '/runs/batch', { definition: echo, runs })).body;
    expect(first.runs.map(({ created }) => created)).toEqual([false, true]);
    expect(first.runs[0]?.run.id).toBe(single.id);

    const again = (await call<StartRunsResult>('POST', '/runs/batch', { definition: echo, runs })).body;
    expect(again.runs.map(({ run, created }) => [run.id, created])).toEqual(first.runs.map(({ run }) => [run.id, false]));
  });

  test('a key in it already used for a different request is a 409, and the rest are started', async () => {
    await call('POST', '/runs/batch', { definition: echo, runs: [{ input: { n: 1 }, idempotencyKey: 'clash:1' }] });
    const clash = await call<{ message: string }>('POST', '/runs/batch', {
      definition: echo,
      runs: [
        { input: { n: 9 }, idempotencyKey: 'clash:1' },
        { input: { n: 2 }, idempotencyKey: 'clash:2' },
      ],
    });
    expect(clash.status).toBe(409);
    const retried = (await call<StartRunsResult>('POST', '/runs/batch', { definition: echo, runs: [{ input: { n: 2 }, idempotencyKey: 'clash:2' }] })).body;
    expect(retried.runs[0]?.created).toBe(false);
  });

  test('none, too many, or no definition is refused, and an invalid definition starts none', async () => {
    expect((await call('POST', '/runs/batch', { definition: echo, runs: [] })).status).toBe(422);
    expect((await call('POST', '/runs/batch', { definition: echo, runs: Array.from({ length: START_BATCH_MAX + 1 }, () => ({})) })).status).toBe(422);
    expect((await call('POST', '/runs/batch', { runs: [{}] })).status).toBe(422);
    const broken = { ...echo, nodes: [{ id: 'v', type: 'nope' }] };
    expect((await call('POST', '/runs/batch', { definition: broken, groupKey: 'broken', runs: [{}, {}] })).status).toBe(422);
    expect((await call('GET', '/run-groups/broken')).status).toBe(404);
  });

  test("the SDK's startMany sends the workflow once with each run's input", async () => {
    const doubled = workflow('doubled-batch', { input: z.object({ n: z.number() }) }, (w) => ({ n: w.input.n }));
    const client = new Junction({ apiKey: SERVICE_KEY, baseUrl: base }).tenant(TENANT);
    const { runs } = await client.runs.startMany(doubled, { runs: [{ input: { n: 4 } }, { input: { n: 5 } }] });
    expect(await Promise.all(runs.map(async ({ run }) => (await client.runs.follow(run.id)).output))).toEqual([{ n: 4 }, { n: 5 }]);
  });
});

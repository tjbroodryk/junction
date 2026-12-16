import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { $, Junction, tools, workflow } from '@junction/sdk';
import { z } from 'zod';
import { TEST_URL, closeTestPool, truncateAll } from '../support/database.js';
import { SERVICE_KEY } from '../support/service.js';

/** Tool calls on a queue, end to end: a run started with the SDK, its calls run by an SDK worker, over HTTP. */
describe('tool workers', () => {
  let app: INestApplication;
  let base = '';
  /** The service: a worker serving every tenant. */
  const install = () => new Junction({ apiKey: SERVICE_KEY, baseUrl: base });
  /** One tenant's client. */
  const client = (tenant: string) => install().tenant(tenant);

  beforeAll(async () => {
    await truncateAll();
    Object.assign(process.env, {
      DATABASE_URL: TEST_URL,
      JUNCTION_SCHEDULER: 'local',
      JUNCTION_EVENT_BUS: 'memory',
      JUNCTION_TOOL_TRANSPORT: 'pull',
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

  const double = tools.direct('double', {
    input: z.object({ n: z.number() }),
    output: z.object({ n: z.number() }),
    execute: async ({ n }) => ({ n: n * 2 }),
  });
  const doubled = workflow('doubled', { input: z.object({ numbers: z.array(z.number()) }) }, (w) => {
    const each = w.map('each', w.input.numbers, { as: 'n' }, (m, n) => m.tool('double', double, { n }).output.n);
    return { total: $.cel<number>('sum(nodes.each.output)'), each: each.output };
  });

  test("a run sends its calls to a queue and a worker in another 'process' answers them", async () => {
    const caller = client('workers');
    const worker = client('workers').workers.serve({ queue: 'maths', tools: [double], concurrency: 4, name: 'test-worker', leaseWaitMs: 1_000 });
    try {
      const { output, run } = await caller.workflows.run(doubled, { input: { numbers: [1, 2, 3, 4, 5] }, toolQueue: 'maths' });
      expect(run.status).toBe('completed');
      expect(run.toolQueue).toBe('maths');
      expect(output).toEqual({ total: 30, each: [2, 4, 6, 8, 10] });
    } finally {
      await worker.stop();
    }
  }, 30_000);

  test('one worker serves several queues', async () => {
    const caller = client('workers');
    const worker = client('workers').workers.serve({ queue: ['maths', 'more-maths'], tools: [double], concurrency: 4, leaseWaitMs: 1_000 });
    try {
      const [a, b] = await Promise.all([
        caller.workflows.run(doubled, { input: { numbers: [1, 2] }, toolQueue: 'maths' }),
        caller.workflows.run(doubled, { input: { numbers: [10, 20] }, toolQueue: 'more-maths' }),
      ]);
      expect(a.output).toEqual({ total: 6, each: [2, 4] });
      expect(b.output).toEqual({ total: 60, each: [20, 40] });
    } finally {
      await worker.stop();
    }
  }, 30_000);

  test("one worker naming no tenant leases and answers every tenant's calls on a queue", async () => {
    const worker = install().workers.serve({ queue: 'shared', tools: [double], concurrency: 4, leaseWaitMs: 1_000 });
    try {
      const [mine, theirs] = await Promise.all([
        client('workers').workflows.run(doubled, { input: { numbers: [1, 2] }, toolQueue: 'shared' }),
        client('another').workflows.run(doubled, { input: { numbers: [3] }, toolQueue: 'shared' }),
      ]);
      expect(mine.output).toEqual({ total: 6, each: [2, 4] });
      expect(theirs.output).toEqual({ total: 6, each: [6] });
    } finally {
      await worker.stop();
    }
  }, 30_000);

  test("a worker serving every tenant renews and answers a call naming the tenant it came with", async () => {
    const caller = client('workers');
    const one = tools.direct('one', { input: z.object({}), execute: async () => ({}) });
    const single = workflow('single', { input: z.object({}) }, (w) => ({ got: w.tool('call', one, {}).output }));
    const started = await caller.workflows.start(single, { input: {}, toolQueue: 'anyone' });
    const { calls } = await caller.toolCalls.lease({ queues: ['anyone'], waitMs: 5_000 });
    const [call] = calls;
    expect(call?.tenantId).toBe('workers');

    const service = install();
    const id = call!.interrupt.id;
    expect((await service.toolCalls.renew(id, 60_000, call!.tenantId)).held).toBe(true);
    // Under another tenant there is no such call.
    await expect(service.interrupts.resolve(id, { outcome: 'success', output: {} }, undefined, 'other')).rejects.toMatchObject({ status: 404 });

    expect((await service.interrupts.resolve(id, { outcome: 'success', output: { by: 'service' } }, 'shared-worker', call!.tenantId)).applied).toBe(true);
    expect((await caller.runs.follow(started.id)).output).toEqual({ got: { by: 'service' } });
  }, 30_000);

  test("an answer sent again for the hand-out that closed the call is told it stood; another hand-out's is not", async () => {
    const caller = client('workers');
    const one = tools.direct('once', { input: z.object({}), execute: async () => ({}) });
    const single = workflow('once', { input: z.object({}) }, (w) => ({ got: w.tool('call', one, {}).output }));
    const started = await caller.workflows.start(single, { input: {}, toolQueue: 'replays' });
    const { calls } = await caller.toolCalls.lease({ queues: ['replays'], waitMs: 5_000 });
    const [call] = calls;
    const id = call!.interrupt.id;

    const first = await caller.interrupts.resolve(id, { outcome: 'success', output: { n: 1 } }, 'w', call!.handout);
    expect([first.applied, first.replayed]).toEqual([true, undefined]);
    // The response to that one lost: sent again, as a worker would.
    const again = await caller.interrupts.resolve(id, { outcome: 'success', output: { n: 1 } }, 'w', call!.handout);
    expect([again.applied, again.replayed]).toEqual([true, true]);
    const other = await caller.interrupts.resolve(id, { outcome: 'success', output: { n: 2 } }, 'w', call!.handout + 1);
    expect([other.applied, other.replayed]).toEqual([false, undefined]);
    expect((await caller.runs.follow(started.id)).output).toEqual({ got: { n: 1 } });
  }, 30_000);

  test('a lease on an empty queue waits no longer than asked, and a renewal of a call not held says so', async () => {
    const workers = client('workers');
    const started = Date.now();
    expect(await workers.toolCalls.lease({ queues: ['empty', 'also-empty'], waitMs: 300 })).toEqual({ calls: [] });
    expect(Date.now() - started).toBeGreaterThanOrEqual(250);
    expect(await workers.toolCalls.renew('int_nothing')).toEqual({ held: false, leaseUntil: null });
  });

  test('a bad queue name is refused', async () => {
    const workers = client('workers');
    await expect(workers.toolCalls.lease({ queues: ['ok', 'a.b'] })).rejects.toThrow('tool queue');
    await expect(workers.toolCalls.lease({ queues: [] })).rejects.toThrow('queue names');
  });
});

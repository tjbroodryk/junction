import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { $, Junction, tools, workflow } from '@junction/sdk';
import { serveRabbitMq } from '@junction/sdk/rabbitmq';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { TEST_URL, closeTestPool, testDb, truncateAll } from '../support/database.js';
import { deleteEverythingUnder } from '../support/rabbitmq.js';
import { SERVICE_KEY } from '../support/service.js';

/**
 * Tool calls pushed through RabbitMQ, end to end: each opened already
 * handed out, sent once that commits,
 * and answered by an SDK worker on the broker. Needs the compose file's broker:
 *
 *   TEST_RABBITMQ_URL=amqp://guest:guest@localhost:5673 bun test test/app/push-tool-calls
 */
const URL = process.env.TEST_RABBITMQ_URL;

describe.if(Boolean(URL))('tool calls pushed through RabbitMQ', () => {
  let app: INestApplication;
  let base = '';
  const prefix = `t${crypto.randomUUID().slice(0, 8)}`;

  beforeAll(async () => {
    await truncateAll();
    Object.assign(process.env, {
      DATABASE_URL: TEST_URL,
      JUNCTION_SCHEDULER: 'local',
      JUNCTION_EVENT_BUS: 'memory',
      JUNCTION_API_KEY: SERVICE_KEY,
    });
    const env = { ...process.env, JUNCTION_TOOL_TRANSPORT: 'rabbitmq', RABBITMQ_URL: URL, RABBITMQ_PREFIX: prefix };
    const { NestFactory } = await import('@nestjs/core');
    const { AppModule } = await import('../../src/app.module.js');
    app = await NestFactory.create(AppModule.forRoot({ env }), { logger: false });
    app.setGlobalPrefix('v1');
    await app.listen(0);
    base = (await app.getUrl()).replace('[::1]', 'localhost');
  });

  afterAll(async () => {
    await app?.close();
    await deleteEverythingUnder(prefix);
    await closeTestPool();
  });

  const double = tools.direct('double', {
    input: z.object({ n: z.number() }),
    output: z.object({ n: z.number() }),
    execute: async ({ n }) => ({ n: n * 2 }),
  });
  const doubled = workflow('pushed-doubled', { input: z.object({ numbers: z.array(z.number()) }) }, (w) => {
    const each = w.map('each', w.input.numbers, { as: 'n' }, (m, n) => m.tool('double', double, { n }).output.n);
    return { total: $.cel<number>('sum(nodes.each.output)'), each: each.output };
  });

  test("a run's calls are written handed out, sent on commit, answered by a broker worker, and leave nothing behind", async () => {
    const worker = serveRabbitMq(new Junction({ apiKey: SERVICE_KEY, baseUrl: base }), { url: URL!, prefix, queue: 'maths', tools: [double], concurrency: 4 });
    try {
      const { output, run } = await new Junction({ apiKey: SERVICE_KEY, baseUrl: base }).tenant('pushed').workflows.run(doubled, { input: { numbers: [1, 2, 3] }, toolQueue: 'maths' });
      expect(run.status).toBe('completed');
      expect(output).toEqual({ total: 12, each: [2, 4, 6] });
      // Each call went out on its first hand-out: written handed out, answered, never handed out again.
      const delivered = await testDb().execute<{ handouts: number; resolved_handout: number }>(
        sql`SELECT handouts, resolved_handout FROM interrupt WHERE run_id IN (SELECT id FROM run WHERE root_run_id = ${run.id}) AND kind = 'tool_call'`,
      );
      expect(delivered.rows).toHaveLength(3);
      expect(delivered.rows.every((row) => row.handouts === 1 && row.resolved_handout === 1)).toBe(true);
    } finally {
      await worker.stop();
    }
  }, 30_000);
});

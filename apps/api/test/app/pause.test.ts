import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import type { LeaseToolCallsResult, DirectToolDefinition, Interrupt, PauseState, RunDetail, RunGroupSummary, WorkflowDefinition, WorkflowNode } from '@junction/shared/v1';
import { readFileTool } from '../harness/support.js';
import { TEST_URL, closeTestPool, truncateAll } from '../support/database.js';
import { TEST_REDIS_ENV, closeTestRedis, flushTestRedis } from '../support/redis.js';
import { SERVICE_KEY, serviceHeaders } from '../support/service.js';

/** The operator's calls, across the install: no tenant named. */
const OPERATOR = null;

function workflow(nodes: WorkflowNode[], output: WorkflowDefinition['output']): WorkflowDefinition {
  return { kind: 'workflow', schemaVersion: 1, name: 'test-flow', inputSchema: { type: 'object' }, nodes, output };
}

/** Asks a person, then a step after: what a pause holds back is the second. */
const askThenAnswer = workflow([{ id: 'ask', type: 'human_input', prompt: 'ok?' } as WorkflowNode], { said: { $expr: 'nodes.ask.output' } });

const readOne = (tool: DirectToolDefinition = readFileTool()) =>
  workflow([{ id: 'read', type: 'tool', tool, args: { path: 'a.ts' } } as WorkflowNode], { got: { $expr: 'nodes.read.output.content' } });

/** Long enough for an advance the local scheduler would have run to have run. */
const quiet = () => new Promise((resolve) => setTimeout(resolve, 400));

/**
 * Pausing end to end, over HTTP against the test database, once with pauses
 * in Postgres and once in Redis: the two places they can live.
 */
for (const where of ['postgres', 'redis'] as const) {
  describe(`pausing, with pauses in ${where}`, () => {
    let app: INestApplication;
    let base = '';

    /** As the tenant `key` names, or the operator with null. */
    const call = async <T>(method: string, path: string, key: string | null, body?: unknown): Promise<{ status: number; body: T }> => {
      const response = await fetch(`${base}/v1${path}`, {
        method,
        headers: serviceHeaders(key ?? undefined),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await response.text();
      return { status: response.status, body: (text ? JSON.parse(text) : undefined) as T };
    };

    /** A tenant of its own for each test, so one test's pauses can't hold another's runs. */
    const tenant = async () => {
      const id = `pausing-${crypto.randomUUID().slice(0, 8)}`;
      return { id, key: id };
    };
    const start = async (key: string, body: Record<string, unknown>) => (await call<RunDetail>('POST', '/runs', key, { input: {}, ...body })).body;
    const run = async (key: string, id: string) => (await call<RunDetail>('GET', `/runs/${id}`, key)).body;
    const open = async (key: string, id: string, kind: string) =>
      (await call<Interrupt[]>('GET', `/runs/${id}/interrupts`, key)).body.filter((interrupt) => interrupt.kind === kind && interrupt.status === 'open');

    /** The run once `done` holds of it, or a failed test saying what it was waiting for. */
    async function until(key: string, id: string, done: (run: RunDetail) => boolean, what: string): Promise<RunDetail> {
      const deadline = Date.now() + 10_000;
      for (;;) {
        const found = await run(key, id);
        if (done(found)) return found;
        if (Date.now() > deadline) throw new Error(`run ${id} never ${what}: ${found.status}`);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    const asking = async (key: string, id: string) => {
      const deadline = Date.now() + 10_000;
      for (;;) {
        const [ask] = await open(key, id, 'human_input');
        if (ask) return ask;
        if (Date.now() > deadline) throw new Error(`run ${id} never asked`);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    };
    const answer = async (key: string, id: string, value: unknown) => {
      const ask = await asking(key, id);
      expect((await call('POST', `/interrupts/${ask.id}/resolve`, key, { resolution: { value }, resolvedBy: 'person' })).status).toBe(200);
    };
    const finished = (key: string, id: string) => until(key, id, (found) => found.status === 'completed' || found.status === 'cancelled' || found.status === 'failed', 'finished');
    const lease = async (key: string, queue: string) =>
      (await call<LeaseToolCallsResult>('POST', '/tool-calls/lease', key, { queues: [queue], waitMs: 0 })).body.calls;

    beforeAll(async () => {
      await truncateAll();
      await flushTestRedis();
      Object.assign(process.env, {
        DATABASE_URL: TEST_URL,
        JUNCTION_SCHEDULER: 'local',
        JUNCTION_EVENT_BUS: 'memory',
        JUNCTION_TOOL_TRANSPORT: 'pull',
        JUNCTION_API_KEY: SERVICE_KEY,
      });
      const env = where === 'redis' ? { ...process.env, JUNCTION_STATE_STORE: 'redis', ...TEST_REDIS_ENV, REDIS_PREFIX: 'pause-test' } : { ...process.env, JUNCTION_STATE_STORE: 'postgres' };
      const { NestFactory } = await import('@nestjs/core');
      const { AppModule } = await import('../../src/app.module.js');
      app = await NestFactory.create(AppModule.forRoot({ env }), { logger: false });
      app.setGlobalPrefix('v1');
      await app.listen(0);
      base = (await app.getUrl()).replace('[::1]', 'localhost');
    });

    afterAll(async () => {
      await app?.close();
    });

    test('a paused group takes no next step; the answer waits, and resuming carries on from it', async () => {
      const { key } = await tenant();
      const started = await start(key, { definition: askThenAnswer, groupKey: 'batch' });
      await asking(key, started.id);

      expect((await call<PauseState>('POST', '/run-groups/batch/pause', key, { reason: 'investigating' })).body).toMatchObject({ paused: true, reason: 'investigating' });
      await answer(key, started.id, 'yes');
      await quiet();
      const held = await run(key, started.id);
      expect(held.status).toBe('waiting');
      expect(held.output).toBeNull();
      expect(held.paused).toBe(true);

      expect((await call<PauseState>('POST', '/run-groups/batch/resume', key)).body.paused).toBe(false);
      expect((await finished(key, started.id)).output).toEqual({ said: 'yes' });
    });

    test('a run started into a paused scope waits before its first step', async () => {
      const { key } = await tenant();
      await call('POST', '/run-groups/batch/pause', key, {});
      const started = await start(key, { definition: askThenAnswer, groupKey: 'batch' });
      await quiet();
      expect(await open(key, started.id, 'human_input')).toHaveLength(0);

      await call('POST', '/run-groups/batch/resume', key);
      await asking(key, started.id);
    });

    test("a tenant's pause holds every group and none of another tenant's; a group resumed under it stays held", async () => {
      const mine = await tenant();
      const other = await tenant();
      const a = await start(mine.key, { definition: askThenAnswer, groupKey: 'a' });
      const loose = await start(mine.key, { definition: askThenAnswer });
      const theirs = await start(other.key, { definition: askThenAnswer });
      for (const [key, id] of [[mine.key, a.id], [mine.key, loose.id], [other.key, theirs.id]] as const) await asking(key, id);

      await call('POST', `/tenants/${mine.id}/pause`, OPERATOR, { reason: 'operator' });
      await call('POST', '/run-groups/a/pause', mine.key, {});
      await answer(mine.key, a.id, 1);
      await answer(mine.key, loose.id, 2);
      await answer(other.key, theirs.id, 3);

      expect((await finished(other.key, theirs.id)).output).toEqual({ said: 3 });
      await quiet();
      expect((await run(mine.key, loose.id)).output).toBeNull();

      await call('POST', '/run-groups/a/resume', mine.key);
      await quiet();
      expect((await run(mine.key, a.id)).output).toBeNull();

      // The tenant's resume leaves a group paused on its own paused.
      await call('POST', '/run-groups/a/pause', mine.key, {});
      await call('POST', `/tenants/${mine.id}/resume`, OPERATOR);
      expect((await finished(mine.key, loose.id)).output).toEqual({ said: 2 });
      await quiet();
      expect((await run(mine.key, a.id)).output).toBeNull();
      await call('POST', '/run-groups/a/resume', mine.key);
      expect((await finished(mine.key, a.id)).output).toEqual({ said: 1 });
    });

    test("a group's summary says it is paused, by its own pause or its tenant's", async () => {
      const { id, key } = await tenant();
      await call('POST', '/run-groups/batch/touch', key, {});
      expect((await call<RunGroupSummary>('GET', '/run-groups/batch', key)).body.paused).toBe(false);
      await call('POST', `/tenants/${id}/pause`, OPERATOR, {});
      expect((await call<RunGroupSummary>('GET', '/run-groups/batch', key)).body.paused).toBe(true);
      expect((await call<PauseState>('GET', `/tenants/${id}/pause`, OPERATOR)).body.paused).toBe(true);
    });

    test('a paused run can still be cancelled', async () => {
      const { key } = await tenant();
      const started = await start(key, { definition: askThenAnswer, groupKey: 'batch' });
      await asking(key, started.id);
      await call('POST', '/run-groups/batch/pause', key, {});
      await call('POST', `/runs/${started.id}/cancel`, key, { reason: 'enough' });
      expect((await finished(key, started.id)).status).toBe('cancelled');
    });

    test("a paused run's tool calls aren't handed to workers until it resumes", async () => {
      const { key } = await tenant();
      const started = await start(key, { definition: readOne(), groupKey: 'batch', toolQueue: 'files' });
      await until(key, started.id, (found) => found.status === 'waiting', 'waited on its call');
      await call('POST', '/run-groups/batch/pause', key, {});
      expect(await lease(key, 'files')).toHaveLength(0);

      await call('POST', '/run-groups/batch/resume', key);
      const [work] = await lease(key, 'files');
      expect(work?.interrupt.runId).toBe(started.id);
    });
  });
}

afterAll(async () => {
  await closeTestRedis();
  await closeTestPool();
});

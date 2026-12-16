import { afterEach, describe, expect, test } from 'bun:test';
import type { ToolWork } from '@junction/shared/v1';
import { tools, type WorkerClient } from '@junction/sdk';
import { serveRedis } from '@junction/sdk/redis';
import { z } from 'zod';
import type { HandedOut } from '../../src/harness/application/tool-hand-outs.js';
import { RedisToolSender, toolStreamName } from '../../src/harness/infrastructure/redis/redis-tool-sender.js';
import { eventually } from '../event-bus/event-bus-contract.js';
import { deleteTestKeys, testRedis } from '../support/redis.js';

const TENANT = 'ten_test0000000000000000';
const OTHER = 'ten_other000000000000000';

function handed(id: string, handout = 1, tenantId = TENANT): HandedOut {
  const now = new Date();
  return {
    interrupt: {
      id,
      runId: 'run_a',
      rootRunId: 'run_a',
      tenantId,
      frameId: 'frm_a',
      kind: 'tool_call',
      status: 'open',
      key: `tool_call:${id}`,
      payload: { toolName: 'read_file', input: { path: 'a.ts' }, queue: 'files' },
      reservationId: null,
      heldClaims: [],
      soleHolder: false,
      settledHolds: [],
      resolution: null,
      resolvedBy: null,
      resolvedHandout: null,
      dueAt: null,
      createdAt: now,
      resolvedAt: null,
    },
    queue: 'files',
    handout,
    leaseUntil: new Date(now.getTime() + 60_000),
  };
}

function answering() {
  const answered: { id: string; resolution: Record<string, unknown> }[] = [];
  const client: WorkerClient = {
    toolCalls: { lease: async () => ({ calls: [] }), renew: async () => ({ held: true, leaseUntil: null }) },
    interrupts: {
      resolve: async (id, resolution) => {
        answered.push({ id, resolution });
        return { interrupt: {} as never, applied: true };
      },
    },
  };
  return { client, answered };
}

const readFile = tools.direct('read_file', { input: z.object({ path: z.string() }), execute: ({ path }) => ({ content: `contents of ${path}` }) });

describe('the Redis tool sender', () => {
  let prefix = '';
  let sender: RedisToolSender | null = null;
  const fresh = () => {
    prefix = `t${crypto.randomUUID().slice(0, 8)}`;
    sender = new RedisToolSender(testRedis(), { prefix });
    return sender;
  };

  afterEach(async () => {
    await deleteTestKeys(`${prefix}:*`);
  });

  test("every tenant's calls on a queue are entries on its one stream, the tenant with each", async () => {
    const sender = fresh();
    await sender.send(TENANT, 'files', [handed('int_1'), handed('int_2', 2)]);
    await sender.send(OTHER, 'files', [handed('int_3', 1, OTHER)]);

    const entries = (await testRedis().xrange(toolStreamName(prefix, 'files'), '-', '+')).map(([, fields]) => {
      const get = (name: string) => fields[fields.indexOf(name) + 1];
      return { work: JSON.parse(get('w') ?? '') as ToolWork, tenant: get('tenantId'), id: get('id') };
    });
    expect(entries.map(({ work, tenant }) => [work.interrupt.id, work.handout, tenant])).toEqual([
      ['int_1', 1, TENANT],
      ['int_2', 2, TENANT],
      ['int_3', 1, OTHER],
    ]);
    expect(entries[0]?.id).toBe('int_1#1');
    expect(entries[0]?.work.interrupt.payload).toMatchObject({ toolName: 'read_file', input: { path: 'a.ts' } });
  });

  test('an SDK worker serves every tenant on its queues, answers each call through the API, and removes it', async () => {
    const sender = fresh();
    const { client, answered } = answering();
    // Calls sent before the worker starts are kept for it.
    await sender.send(TENANT, 'files', [handed('int_1')]);
    const worker = serveRedis(client, { redis: testRedis(), prefix, queue: ['files', 'disk'], tools: [readFile], concurrency: 2 });
    try {
      await sender.send(TENANT, 'files', [handed('int_2')]);
      await sender.send(OTHER, 'disk', [handed('int_3', 1, OTHER)]);
      await eventually(() => expect(answered.map((entry) => entry.id).sort()).toEqual(['int_1', 'int_2', 'int_3']), 10_000);
      expect(answered.find((entry) => entry.id === 'int_1')?.resolution).toEqual({ outcome: 'success', output: { content: 'contents of a.ts' }, startedAt: expect.any(String) });
      await eventually(async () => expect(await testRedis().xlen(toolStreamName(prefix, 'files'))).toBe(0), 10_000);
      await eventually(async () => expect(await testRedis().xlen(toolStreamName(prefix, 'disk'))).toBe(0), 10_000);
    } finally {
      await worker.stop();
    }
  }, 20_000);

  test("a call held by a worker that died goes to another once it goes unrenewed", async () => {
    const sender = fresh();
    await sender.send(TENANT, 'files', [handed('int_orphan')]);
    // A worker that took the call and died: pending under its name, never renewed.
    await testRedis().call('XREADGROUP', 'GROUP', 'workers', 'dead-worker', 'COUNT', 1, 'STREAMS', toolStreamName(prefix, 'files'), '>');
    const pending = (await testRedis().xpending(toolStreamName(prefix, 'files'), 'workers')) as [number, ...unknown[]];
    expect(pending[0]).toBe(1);

    const second = answering();
    const worker = serveRedis(second.client, { redis: testRedis(), prefix, queue: 'files', tools: [readFile], concurrency: 1, claimIdleMs: 600 });
    try {
      await eventually(() => expect(second.answered.map((entry) => entry.id)).toEqual(['int_orphan']), 5_000);
    } finally {
      await worker.stop();
    }
  }, 15_000);
});

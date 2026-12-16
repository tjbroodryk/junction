import { afterEach, describe, expect, test } from 'bun:test';
import amqp from 'amqplib';
import type { ToolWork } from '@junction/shared/v1';
import type { HandedOut } from '../../src/harness/application/tool-hand-outs.js';
import { RabbitMqToolSender, toolQueueName } from '../../src/harness/infrastructure/rabbitmq/rabbitmq-tool-sender.js';
import { tools, type WorkerClient } from '@junction/sdk';
import { serveRabbitMq } from '@junction/sdk/rabbitmq';
import { z } from 'zod';
import { eventually } from '../event-bus/event-bus-contract.js';
import { deleteEverythingUnder, queueDepth } from '../support/rabbitmq.js';

/**
 * Against a real broker, opt-in:
 *
 *   TEST_RABBITMQ_URL=amqp://guest:guest@localhost:5673 bun test test/integration/rabbitmq
 */
const URL = process.env.TEST_RABBITMQ_URL;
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

if (URL) {
  describe('the RabbitMQ tool sender', () => {
    const prefix = `t${crypto.randomUUID().slice(0, 8)}`;
    const sender = new RabbitMqToolSender({ url: URL, prefix });

    afterEach(async () => {
      await sender.stop();
      await deleteEverythingUnder(prefix);
    });

    test("every tenant's calls on a queue are persistent messages on its one broker queue, the tenant in the headers", async () => {
      await sender.send(TENANT, 'files', [handed('int_1'), handed('int_2', 2)]);
      await sender.send(OTHER, 'files', [handed('int_3', 1, OTHER)]);

      const connection = await amqp.connect(URL);
      try {
        const channel = await connection.createChannel();
        const name = toolQueueName(prefix, 'files');
        const received: { work: ToolWork; persistent: boolean; messageId: string; tenant: unknown }[] = [];
        for (let i = 0; i < 3; i += 1) {
          const message = await channel.get(name, { noAck: true });
          if (!message) throw new Error('a call is missing from the queue');
          received.push({ work: JSON.parse(message.content.toString()), persistent: message.properties.deliveryMode === 2, messageId: message.properties.messageId, tenant: message.properties.headers?.tenantId });
        }
        expect(received.map(({ work, tenant }) => [work.interrupt.id, work.handout, tenant])).toEqual([
          ['int_1', 1, TENANT],
          ['int_2', 2, TENANT],
          ['int_3', 1, OTHER],
        ]);
        expect(received.every(({ persistent }) => persistent)).toBe(true);
        expect(received[0]?.messageId).toBe('int_1#1');
        expect(received[0]?.work.interrupt.payload).toMatchObject({ toolName: 'read_file', input: { path: 'a.ts' } });
      } finally {
        await connection.close();
      }
    });

    test('an SDK worker serves every tenant on its queues, answers each call through the API, and acks it', async () => {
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
      const readFile = tools.direct('read_file', { input: z.object({ path: z.string() }), execute: ({ path }) => ({ content: `contents of ${path}` }) });
      // The worker first: it declares the queue, so nothing published before it is lost either way.
      const worker = serveRabbitMq(client, { url: URL, prefix, queue: ['files', 'disk'], tools: [readFile], concurrency: 2 });
      try {
        await sender.send(TENANT, 'files', [handed('int_1'), handed('int_2')]);
        await sender.send(OTHER, 'disk', [handed('int_3', 1, OTHER)]);
        await eventually(() => expect(answered.map((entry) => entry.id).sort()).toEqual(['int_1', 'int_2', 'int_3']), 10_000);
        expect(answered.find((entry) => entry.id === 'int_1')?.resolution).toEqual({ outcome: 'success', output: { content: 'contents of a.ts' }, startedAt: expect.any(String) });
        await eventually(async () => expect(await queueDepth(toolQueueName(prefix, 'files'))).toBe(0), 10_000);
        await eventually(async () => expect(await queueDepth(toolQueueName(prefix, 'disk'))).toBe(0), 10_000);
      } finally {
        await worker.stop();
      }
    }, 20_000);
  });
} else {
  describe('the RabbitMQ tool sender', () => {
    test.skip('TEST_RABBITMQ_URL is not set', () => {});
  });
}

import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import type { WakeDedupe } from '../../src/harness/application/ports.js';
import { PodStopping } from '../../src/harness/domain/errors.js';
import { PostgresWakeDedupe } from '../../src/harness/infrastructure/postgres/postgres-wake-dedupe.js';
import { RabbitMqScheduler } from '../../src/harness/infrastructure/rabbitmq/rabbitmq-scheduler.js';
import { closeTestPool, testDb, truncateAll } from '../support/database.js';
import { closeConnection, deleteEverythingUnder, queueDepth } from '../support/rabbitmq.js';

/**
 * Against a real broker, opt-in:
 *
 *   docker compose --profile rabbitmq up -d --wait
 *   TEST_RABBITMQ_URL=amqp://guest:guest@localhost:5673 bun test test/integration/rabbitmq
 */
const URL = process.env.TEST_RABBITMQ_URL;

/** A pod: a scheduler and what it advanced, with an advance that does what the test says. */
function pod(prefix: string, name: string, advance: (runId: string) => Promise<unknown> = async () => 'advanced', dedupe?: WakeDedupe) {
  const scheduler = new RabbitMqScheduler({ url: URL ?? '', prefix, connectionName: name, concurrency: 4 }, dedupe);
  const advanced: { runId: string; at: number }[] = [];
  const drained: string[] = [];
  scheduler.attach(
    {
      advance: async (runId) => {
        advanced.push({ runId, at: Date.now() });
        return advance(runId);
      },
    },
    { drain: async (key) => drained.push(key) },
  );
  return { scheduler, advanced, drained };
}

async function eventually(check: () => void | Promise<void>, withinMs = 5_000): Promise<void> {
  const until = Date.now() + withinMs;
  for (;;) {
    try {
      await check();
      return;
    } catch (error) {
      if (Date.now() > until) throw error;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
}

if (URL) {
  describe('the RabbitMQ scheduler', () => {
    let prefix = '';
    const stops: (() => Promise<void>)[] = [];
    const started = (w: ReturnType<typeof pod>) => {
      stops.push(() => w.scheduler.stop());
      return w;
    };

    afterEach(async () => {
      await Promise.all(stops.splice(0).map((stop) => stop()));
      await deleteEverythingUnder(prefix);
    });
    afterAll(closeTestPool);

    test('delivers a wake and a drain to a consumer, and acks them once handled', async () => {
      prefix = `test_${crypto.randomUUID().slice(0, 8)}`;
      const a = started(pod(prefix, `${prefix} a`));
      await a.scheduler.start();
      await a.scheduler.wake('run_1');
      await a.scheduler.drain('ten_1::github:api');
      await eventually(() => {
        expect(a.advanced.map((entry) => entry.runId)).toEqual(['run_1']);
        expect(a.drained).toEqual(['ten_1::github:api']);
      });
      await eventually(async () => expect(await queueDepth(`${prefix}.harness.wake`)).toBe(0));
    });

    test('runs under way are delivered ahead of new ones, and urgent ahead of both, through a delay too', async () => {
      prefix = `test_${crypto.randomUUID().slice(0, 8)}`;
      // Queued before anyone consumes, so the broker orders them all.
      const sender = started(pod(prefix, `${prefix} sender`));
      for (const run of ['new_1', 'new_2']) await sender.scheduler.wake(run, { priority: 'new' });
      await sender.scheduler.wake('ongoing_1');
      await sender.scheduler.wake('urgent_1', { priority: 'urgent' });
      await sender.scheduler.wake('delayed_ongoing', { delayMs: 300 });
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      const a = started(pod(prefix, `${prefix} a`));
      await a.scheduler.start();
      await eventually(() => expect(a.advanced).toHaveLength(5));
      const order = a.advanced.map((entry) => entry.runId);
      expect(order[0]).toBe('urgent_1');
      expect(new Set(order.slice(1, 3))).toEqual(new Set(['ongoing_1', 'delayed_ongoing']));
      expect(order.slice(3)).toEqual(['new_1', 'new_2']);
    });

    test('a delayed wake arrives when due, not before, and a repeated dedupe key collapses', async () => {
      prefix = `test_${crypto.randomUUID().slice(0, 8)}`;
      const a = started(pod(prefix, `${prefix} a`));
      await a.scheduler.start();
      const sentAt = Date.now();
      await a.scheduler.wake('run_later', { delayMs: 1_300, dedupeKey: 'run_later:due:1' });
      await a.scheduler.wake('run_later', { delayMs: 1_300, dedupeKey: 'run_later:due:1' });
      await eventually(() => expect(a.advanced).toHaveLength(1), 6_000);
      const [delivered] = a.advanced;
      const waited = (delivered?.at ?? 0) - sentAt;
      expect(waited).toBeGreaterThanOrEqual(1_300 - 30);
      expect(waited).toBeLessThan(3_000);
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(a.advanced).toHaveLength(1);
    });

    test('a delayed wake scheduled on two pods with one dedupe key is delivered once', async () => {
      prefix = `test_${crypto.randomUUID().slice(0, 8)}`;
      await truncateAll();
      const shared = new PostgresWakeDedupe(testDb() as never);
      const a = started(pod(prefix, `${prefix} a`, undefined, shared));
      const b = started(pod(prefix, `${prefix} b`, undefined, shared));
      await a.scheduler.start();
      await b.scheduler.start();
      await a.scheduler.wake('run_shared', { delayMs: 300, dedupeKey: 'run_shared:due:1' });
      await b.scheduler.wake('run_shared', { delayMs: 300, dedupeKey: 'run_shared:due:1' });
      await eventually(() => expect(a.advanced.length + b.advanced.length).toBe(1), 4_000);
      await new Promise((resolve) => setTimeout(resolve, 800));
      expect(a.advanced.length + b.advanced.length).toBe(1);
    });

    test('a wake its pod never acked, because the pod died, goes to another pod at once', async () => {
      prefix = `test_${crypto.randomUUID().slice(0, 8)}`;
      // A hangs inside the advance, as a pod does mid-step, then loses its connection.
      const a = started(pod(prefix, `${prefix} a`, () => new Promise(() => {})));
      const b = started(pod(prefix, `${prefix} b`));
      await a.scheduler.start();
      await a.scheduler.wake('run_orphan');
      await eventually(() => expect(a.advanced).toHaveLength(1));
      await b.scheduler.start();
      expect(b.advanced).toHaveLength(0);

      await closeConnection(`${prefix} a`);
      await eventually(() => expect(b.advanced.map((entry) => entry.runId)).toEqual(['run_orphan']), 3_000);
    });

    test('a pod that is shutting down puts the wake back for one that is staying', async () => {
      prefix = `test_${crypto.randomUUID().slice(0, 8)}`;
      const leaving = started(pod(prefix, `${prefix} leaving`, async () => {
        throw new PodStopping();
      }));
      await leaving.scheduler.start();
      await leaving.scheduler.wake('run_handed');
      await eventually(() => expect(leaving.advanced.length).toBeGreaterThan(0));
      await leaving.scheduler.stopReceiving();

      const staying = started(pod(prefix, `${prefix} staying`));
      await staying.scheduler.start();
      await eventually(() => expect(staying.advanced.map((entry) => entry.runId)).toEqual(['run_handed']));
    });

    test('a failing advance is retried later rather than lost', async () => {
      prefix = `test_${crypto.randomUUID().slice(0, 8)}`;
      let calls = 0;
      const a = started(pod(prefix, `${prefix} a`, async () => {
        calls += 1;
        if (calls === 1) throw new Error('the database blinked');
        return 'advanced';
      }));
      await a.scheduler.start();
      await a.scheduler.wake('run_flaky');
      await eventually(() => expect(a.advanced).toHaveLength(2), 6_000);
    });
  });
} else {
  describe('the RabbitMQ scheduler', () => {
    test.skip('TEST_RABBITMQ_URL is not set', () => {});
  });
}

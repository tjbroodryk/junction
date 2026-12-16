import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import type { WakeDedupe } from '../../src/harness/application/ports.js';
import { PodStopping } from '../../src/harness/domain/errors.js';
import { PostgresWakeDedupe } from '../../src/harness/infrastructure/postgres/postgres-wake-dedupe.js';
import { RedisScheduler } from '../../src/harness/infrastructure/redis/redis-scheduler.js';
import { closeTestPool, testDb, truncateAll } from '../support/database.js';
import { closeTestRedis, deleteTestKeys, testRedis } from '../support/redis.js';

/** A pod: a scheduler and what it advanced, with an advance that does what the test says. */
function pod(
  prefix: string,
  advance: (runId: string) => Promise<unknown> = async () => 'advanced',
  options: { dedupe?: WakeDedupe; claimIdleMs?: number } = {},
) {
  const scheduler = new RedisScheduler(testRedis(), { prefix, concurrency: 4, claimIdleMs: options.claimIdleMs }, options.dedupe);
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

async function streamLength(prefix: string, priority: string): Promise<number> {
  return testRedis().xlen(`${prefix}:{sched}:wake:${priority}`);
}

describe('the Redis scheduler', () => {
  let prefix = '';
  const stops: (() => Promise<void>)[] = [];
  const started = (w: ReturnType<typeof pod>) => {
    stops.push(() => w.scheduler.stop());
    return w;
  };
  const fresh = () => {
    prefix = `test_${crypto.randomUUID().slice(0, 8)}`;
    return prefix;
  };

  afterEach(async () => {
    await Promise.all(stops.splice(0).map((stop) => stop()));
    await deleteTestKeys(`${prefix}:*`);
  });
  afterAll(async () => {
    await closeTestRedis();
    await closeTestPool();
  });

  test('delivers a wake and a drain to a consumer, and removes them once handled', async () => {
    const a = started(pod(fresh()));
    await a.scheduler.start();
    await a.scheduler.wake('run_1');
    await a.scheduler.drain('ten_1::github:api');
    await eventually(() => {
      expect(a.advanced.map((entry) => entry.runId)).toEqual(['run_1']);
      expect(a.drained).toEqual(['ten_1::github:api']);
    });
    await eventually(async () => expect(await streamLength(prefix, 'ongoing')).toBe(0));
  });

  test('runs under way are delivered ahead of new ones, and urgent ahead of both, through a delay too', async () => {
    fresh();
    // Sent before anyone consumes, so the streams hold them all.
    const sender = started(pod(prefix));
    for (const run of ['new_1', 'new_2']) await sender.scheduler.wake(run, { priority: 'new' });
    await sender.scheduler.wake('ongoing_1');
    await sender.scheduler.wake('urgent_1', { priority: 'urgent' });
    await sender.scheduler.wake('delayed_ongoing', { delayMs: 300 });
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    const a = started(pod(prefix));
    await a.scheduler.start();
    await eventually(() => expect(a.advanced).toHaveLength(5));
    const order = a.advanced.map((entry) => entry.runId);
    expect(order[0]).toBe('urgent_1');
    expect(new Set(order.slice(1, 3))).toEqual(new Set(['ongoing_1', 'delayed_ongoing']));
    expect(order.slice(3)).toEqual(['new_1', 'new_2']);
  });

  test('a delayed wake arrives when due, not before, and a repeated dedupe key collapses', async () => {
    const a = started(pod(fresh()));
    await a.scheduler.start();
    const sentAt = Date.now();
    await a.scheduler.wake('run_later', { delayMs: 1_300, dedupeKey: 'run_later:due:1' });
    await a.scheduler.wake('run_later', { delayMs: 1_300, dedupeKey: 'run_later:due:1' });
    await eventually(() => expect(a.advanced).toHaveLength(1), 6_000);
    const [delivered] = a.advanced;
    const waited = (delivered?.at ?? 0) - sentAt;
    expect(waited).toBeGreaterThanOrEqual(1_300 - 30);
    expect(waited).toBeLessThan(2_000);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(a.advanced).toHaveLength(1);
  });

  test('a delayed wake sent by a pod that does not consume is still moved and delivered', async () => {
    fresh();
    const sender = started(pod(prefix));
    const a = started(pod(prefix));
    await a.scheduler.start();
    await sender.scheduler.wake('run_elsewhere', { delayMs: 400 });
    await eventually(() => expect(a.advanced.map((entry) => entry.runId)).toEqual(['run_elsewhere']), 2_000);
  });

  test('a delayed wake scheduled on two pods with one dedupe key is delivered once', async () => {
    fresh();
    await truncateAll();
    const shared = new PostgresWakeDedupe(testDb() as never);
    const a = started(pod(prefix, undefined, { dedupe: shared }));
    const b = started(pod(prefix, undefined, { dedupe: shared }));
    await a.scheduler.start();
    await b.scheduler.start();
    await a.scheduler.wake('run_shared', { delayMs: 300, dedupeKey: 'run_shared:due:1' });
    await b.scheduler.wake('run_shared', { delayMs: 300, dedupeKey: 'run_shared:due:1' });
    await eventually(() => expect(a.advanced.length + b.advanced.length).toBe(1), 4_000);
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(a.advanced.length + b.advanced.length).toBe(1);
  });

  test('a wake held by a pod that died goes to another once it goes unrenewed, and not while it is renewed', async () => {
    fresh();
    // A hangs inside the advance, as a pod does mid-step.
    const a = started(pod(prefix, () => new Promise(() => {}), { claimIdleMs: 600 }));
    const b = started(pod(prefix, undefined, { claimIdleMs: 600 }));
    await a.scheduler.start();
    await a.scheduler.wake('run_orphan');
    await eventually(() => expect(a.advanced).toHaveLength(1));
    await b.scheduler.start();
    // Well past the idle limit, but A is alive and renewing.
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(b.advanced).toHaveLength(0);

    await a.scheduler.stop();
    await eventually(() => expect(b.advanced.map((entry) => entry.runId)).toEqual(['run_orphan']), 3_000);
  });

  test('a pod that is shutting down puts the wake back for one that is staying', async () => {
    fresh();
    const leaving = started(pod(prefix, async () => {
      throw new PodStopping();
    }));
    await leaving.scheduler.start();
    await leaving.scheduler.wake('run_handed');
    await eventually(() => expect(leaving.advanced.length).toBeGreaterThan(0));
    await leaving.scheduler.stopReceiving();

    const staying = started(pod(prefix));
    await staying.scheduler.start();
    await eventually(() => expect(staying.advanced.map((entry) => entry.runId)).toEqual(['run_handed']));
  });

  test('a failing advance is retried later rather than lost', async () => {
    let calls = 0;
    const a = started(pod(fresh(), async () => {
      calls += 1;
      if (calls === 1) throw new Error('the database blinked');
      return 'advanced';
    }));
    await a.scheduler.start();
    await a.scheduler.wake('run_flaky');
    await eventually(() => expect(a.advanced).toHaveLength(2), 6_000);
  });

  test('takes no more than its concurrency at once, leaving the rest on the stream', async () => {
    fresh();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const a = started(pod(prefix, () => gate));
    await a.scheduler.start();
    for (let i = 0; i < 6; i += 1) await a.scheduler.wake(`run_${i}`);
    await eventually(() => expect(a.advanced).toHaveLength(4));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(a.advanced).toHaveLength(4);
    release();
    await eventually(() => expect(a.advanced).toHaveLength(6));
  });
});

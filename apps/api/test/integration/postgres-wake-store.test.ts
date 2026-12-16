import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import type { WakeStore } from '../../src/harness/application/wake-dispatcher.js';
import { MemoryWakeStore } from '../../src/harness/infrastructure/memory/memory-wake-store.js';
import { PolledWakeStore } from '../../src/harness/infrastructure/postgres/polled-wake-store.js';
import { PostgresWakeStore } from '../../src/harness/infrastructure/postgres/postgres-wake-store.js';
import { TEST_URL, closeTestPool, testDb, truncateAll } from '../support/database.js';

const stores: [string, () => WakeStore & { onModuleDestroy?: () => Promise<void> }][] = [
  ['memory', () => new MemoryWakeStore()],
  ['postgres', () => new PostgresWakeStore(testDb() as never, TEST_URL)],
  ['polled', () => new PolledWakeStore(testDb() as never, { minPollMs: 50, maxPollMs: 400 })],
];

describe('the polled wake outbox, across pods', () => {
  test("a dispatcher waiting on one pod takes another pod's wake within its longest poll, with no LISTEN", async () => {
    await truncateAll();
    const waiter = new PolledWakeStore(testDb() as never, { minPollMs: 50, maxPollMs: 400 });
    const adder = new PolledWakeStore(testDb() as never, { minPollMs: 50, maxPollMs: 400 });
    // Idle long enough to have backed off all the way.
    for (let i = 0; i < 5; i += 1) {
      await waiter.takeDue(new Date(), 10, 1_000);
    }
    const added = Date.now();
    await adder.add({ target: { kind: 'advance', runId: 'run_1' }, dueAt: new Date(), dedupeKey: null });
    let taken: unknown[] = [];
    while (taken.length === 0) {
      await waiter.waitForChange(60_000);
      taken = await waiter.takeDue(new Date(), 10, 1_000);
    }
    expect(Date.now() - added).toBeLessThan(600);
  });
});

afterAll(closeTestPool);

for (const [name, make] of stores) {
  describe(`the ${name} wake outbox`, () => {
    let store: ReturnType<typeof make>;

    beforeEach(async () => {
      await store?.onModuleDestroy?.();
      await truncateAll();
      store = make();
    });

    test('a delayed wake with a dedupe key is written once; an undeduped one every time', async () => {
      const dueAt = new Date(Date.now() + 60_000);
      expect(await store.add({ target: { kind: 'advance', runId: 'run_1' }, dueAt, dedupeKey: 'run_1:retry:1' })).not.toBeNull();
      expect(await store.add({ target: { kind: 'advance', runId: 'run_1' }, dueAt, dedupeKey: 'run_1:retry:1' })).toBeNull();
      expect(await store.add({ target: { kind: 'advance', runId: 'run_1' }, dueAt: new Date(), dedupeKey: null })).not.toBeNull();
      expect(await store.add({ target: { kind: 'advance', runId: 'run_1' }, dueAt: new Date(), dedupeKey: null })).not.toBeNull();
    });

    test('only due wakes are claimed, oldest first, and a claimed one is not claimed again until its lease lapses', async () => {
      const now = Date.now();
      await store.add({ target: { kind: 'advance', runId: 'later' }, dueAt: new Date(now + 60_000), dedupeKey: null });
      await store.add({ target: { kind: 'drain', resourceKey: 'k' }, dueAt: new Date(now - 1_000), dedupeKey: null });
      await store.add({ target: { kind: 'advance', runId: 'first' }, dueAt: new Date(now - 2_000), dedupeKey: null });

      const due = await store.takeDue(new Date(), 10, 150);
      expect(due.map((wake) => wake.target)).toEqual([
        { kind: 'advance', runId: 'first' },
        { kind: 'drain', resourceKey: 'k' },
      ]);
      expect(due.every((wake) => wake.attempts === 1)).toBe(true);
      expect(await store.takeDue(new Date(), 10, 150)).toEqual([]);
      expect(await store.acquireLease(due[0]!.id, 150)).toBe(false);
      expect((await store.nextDue())?.getTime()).toBe(now + 60_000);

      await new Promise((resolve) => setTimeout(resolve, 200));
      const again = await store.takeDue(new Date(), 10, 150);
      expect(again).toHaveLength(2);
      expect(again.every((wake) => wake.attempts === 2)).toBe(true);
    });

    test('a released wake comes back at its new time; a done one is gone', async () => {
      const wake = (await store.add({ target: { kind: 'advance', runId: 'run_1' }, dueAt: new Date(), dedupeKey: null }))!;
      expect(await store.acquireLease(wake.id, 60_000)).toBe(true);
      const later = new Date(Date.now() + 5_000);
      await store.release(wake.id, later);
      expect((await store.nextDue())?.getTime()).toBe(later.getTime());
      expect((await store.nextFor({ kind: 'advance', runId: 'run_1' }))?.id).toBe(wake.id);
      expect(await store.nextFor({ kind: 'advance', runId: 'run_2' })).toBeNull();

      await store.sent(wake.id);
      expect(await store.nextDue()).toBeNull();
    });

    test('a waiting dispatcher is woken by a wake added, not left to its timeout', async () => {
      // Postgres hears of it by LISTEN, which takes a moment to be listening.
      await store.waitForChange(50);
      const started = Date.now();
      const waiting = store.waitForChange(5_000);
      setTimeout(() => void store.add({ target: { kind: 'advance', runId: 'run_1' }, dueAt: new Date(), dedupeKey: null }), 50);
      await waiting;
      expect(Date.now() - started).toBeLessThan(2_000);
    });

    test('a wait ends when its signal aborts', async () => {
      const abort = new AbortController();
      const started = Date.now();
      setTimeout(() => abort.abort(), 30);
      await store.waitForChange(5_000, abort.signal);
      expect(Date.now() - started).toBeLessThan(2_000);
    });
  });
}

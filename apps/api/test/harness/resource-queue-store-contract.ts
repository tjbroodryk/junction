import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import type { HarnessStore, ResourceQueueStore, RunPauseStore } from '../../src/harness/application/ports.js';
import { compareWithinTenant } from '../../src/harness/domain/fair-queue.js';

/** One fair-queue store under test, over the harness store whose interrupts it queues. */
export interface QueueUnderTest {
  queue: ResourceQueueStore;
  store: HarnessStore;
  /** Where its pauses are: none in memory, which has none. */
  pauses: RunPauseStore | null;
  /** A tenant runs can belong to; the default one when no id is given. */
  tenant(id?: string): Promise<string>;
  reset(): Promise<void>;
  close(): Promise<void>;
}

const now = () => new Date();
const later = (ms: number) => new Date(Date.now() + ms);
/** Parks a millisecond or two apart, so "oldest first" has an answer on every store's clock. */
const tick = () => new Promise((resolve) => setTimeout(resolve, 3));

/**
 * What every `ResourceQueueStore` promises the drain, the admission and the
 * sweeper: Postgres reading the interrupts, memory reading its store's, and
 * Redis keeping an index of its own.
 */
export function resourceQueueStoreContract(name: string, make: () => Promise<QueueUnderTest>, options: { pauses: boolean }) {
  describe(`resource queue contract: ${name}`, () => {
    let world: QueueUnderTest;
    let tenantId: string;
    const queue = () => world.queue;
    const pauses = () => {
      if (!world.pauses) throw new Error(`${name} has no pauses`);
      return world.pauses;
    };

    beforeEach(async () => {
      world ??= await make();
      await world.reset();
      tenantId = await world.tenant();
    });

    afterAll(async () => {
      await world?.close();
    });

    /** A root run with one step parked on `key`, told to the queue first as the admission does. */
    async function park(runId: string, key: string, options: { priority?: number; tenant?: string; groupKey?: string } = {}) {
      const tenant = options.tenant ?? tenantId;
      const { run } = await world.store.createRun({
        id: runId,
        tenantId: tenant,
        processKind: 'agent',
        processName: 'agent',
        definition: { kind: 'agent', name: 'agent', model: 'm' } as never,
        input: null,
        priority: options.priority ?? 0,
        groupKey: options.groupKey ?? null,
      });
      const { frame } = await world.store.openFrame({ runId, tenantId: tenant, key: 'turn:1', kind: 'agent.llm', input: null, leaseMs: 60_000 });
      const claims = [{ key, meter: 'api-call', estimate: 3 }];
      const interruptId = `int_${runId}`;
      await queue().addWaiter({
        interruptId,
        resourceKey: key,
        runId,
        rootRunId: runId,
        tenantId: tenant,
        frameId: frame.id,
        claims,
        priority: run.priority,
        root: { createdAt: run.createdAt, firstGrantedAt: run.firstGrantedAt },
        parkedAt: now(),
      });
      await world.store.openInterrupts([
        { id: interruptId, runId, rootRunId: runId, tenantId: tenant, frameId: frame.id, kind: 'resource', key: 'resource:turn:1#1', payload: { resourceKey: key, frameKey: 'turn:1', attempt: 1, claims } },
      ]);
      await tick();
      return { interruptId, frameId: frame.id };
    }

    test('a newcomer behind waiters asks a drain mid-pass to go round again', async () => {
      await queue().enqueue('k', now(), now());
      // Nobody holds the key: the drain already coming will see the newcomer.
      await queue().nudge('k', now());
      const first = await queue().acquireDrainLease('k', 'd1', now(), later(30_000));
      expect(await queue().release('k', 'd1', first!, null)).toEqual({ drainRequested: false });

      const tags = await queue().acquireDrainLease('k', 'd1', now(), later(30_000));
      await queue().nudge('k', now());
      expect(await queue().release('k', 'd1', tags!, null)).toEqual({ drainRequested: true });
    });

    test('one drainer holds a key; a second is turned away and asks for another pass', async () => {
      const first = await queue().acquireDrainLease('k', 'd1', now(), later(30_000));
      expect(first).toEqual({ virtualTime: 0, shares: new Map() });
      expect(await queue().acquireDrainLease('k', 'd2', now(), later(30_000))).toBeNull();

      first!.virtualTime = 7;
      first!.shares.set(tenantId, { finishTag: 9, weight: 1 });
      expect(await queue().release('k', 'd1', first!, null)).toEqual({ drainRequested: true });

      const again = await queue().acquireDrainLease('k', 'd2', now(), later(30_000));
      expect(again?.virtualTime).toBe(7);
      expect(again?.shares.get(tenantId)).toEqual({ finishTag: 9, weight: 1 });
      expect(await queue().release('k', 'd2', again!, null)).toEqual({ drainRequested: false });
    });

    test('a held lease is renewed by its holder only', async () => {
      await queue().acquireDrainLease('k', 'd1', now(), later(30_000));
      expect(await queue().renew('k', 'd1', later(60_000))).toBe(true);
      expect(await queue().renew('k', 'd2', later(60_000))).toBe(false);
    });

    test('an expired lease can be taken over, and the old holder lets go of nothing', async () => {
      await queue().acquireDrainLease('k', 'd1', now(), later(-1));
      expect(await queue().acquireDrainLease('k', 'd2', now(), later(30_000))).not.toBeNull();
      expect(await queue().release('k', 'd1', { virtualTime: 99, shares: new Map() }, null)).toEqual({ drainRequested: false });
      expect((await queue().acquireDrainLease('k', 'd2', now(), later(30_000)))?.virtualTime).toBe(0);
    });

    test('enqueue pulls the next drain earlier, never later, and flags a drain in progress', async () => {
      await queue().enqueue('k', later(10_000), now());
      await queue().enqueue('k', later(60_000), now());
      expect(await queue().dueDrains(later(11_000), 10)).toEqual(['k']);
      expect(await queue().dueDrains(later(5_000), 10)).toEqual([]);

      const tags = await queue().acquireDrainLease('k', 'd1', now(), later(30_000));
      await queue().enqueue('k', null, now());
      expect(await queue().release('k', 'd1', tags!, null)).toEqual({ drainRequested: true });
    });

    test('waiters come back oldest first with what the order needs; keys with waiters are found', async () => {
      await park('run_a', 'k');
      await park('run_b', 'k', { priority: 9 });
      await park('run_c', 'other');
      await queue().markGranted(['run_a'], new Date('2026-01-01T00:00:00Z'));
      await queue().markGranted(['run_a'], new Date('2027-01-01T00:00:00Z'));

      const waiters = await queue().waiters('k', { perTenant: 10, total: 10 });
      expect(waiters.map((waiter) => waiter.runId)).toEqual(['run_a', 'run_b']);
      expect(waiters[0]?.rootFirstGrantedAt?.toISOString()).toBe('2026-01-01T00:00:00.000Z');
      expect(waiters[1]).toMatchObject({ priority: 9, rootFirstGrantedAt: null, tenantId });
      expect(waiters[0]?.claims).toEqual([{ key: 'k', meter: 'api-call', estimate: 3 }]);

      expect(await queue().keysWithWaiters(['k', 'none', 'other'])).toEqual(['k', 'other']);
      await park('run_d', 'platform::llm::anthropic::m::api-call');
      expect(await queue().depth()).toEqual({ tenant: 3, platform: 1 });
    });

    test("one tenant's backlog doesn't crowd another's waiters out of the window", async () => {
      const other = await world.tenant('ten_other000000000000000');
      const third = await world.tenant('ten_third000000000000000');
      for (let i = 0; i < 6; i += 1) await park(`run_a${i}`, 'k');
      await park('run_a_chat', 'k', { priority: 9 });
      await park('run_b', 'k', { tenant: other });
      await park('run_c', 'k', { tenant: third });
      // The backlogged tenant has been served, so it is furthest ahead.
      const tags = await queue().acquireDrainLease('k', 'd1', now(), later(30_000));
      tags!.shares.set(tenantId, { finishTag: 5, weight: 1 });
      await queue().release('k', 'd1', tags!, null);

      // Every tenant's first comes before anyone's second, and the chat step
      // leads its tenant, so it's in although six of its tenant's parked first.
      const window = await queue().waiters('k', { perTenant: 3, total: 5 });
      expect(window.map((waiter) => waiter.runId)).toEqual(['run_a0', 'run_a1', 'run_a_chat', 'run_b', 'run_c']);

      const cut = await queue().waiters('k', { perTenant: 3, total: 2 });
      expect(cut.map((waiter) => waiter.runId)).toEqual(['run_b', 'run_c']);
    });

    test("a tenant's higher priority goes first, ahead even of roots under way; within one, started roots first", async () => {
      await park('run_low_started', 'k');
      await park('run_mid', 'k', { priority: 5 });
      await park('run_mid_started', 'k', { priority: 5 });
      await park('run_high', 'k', { priority: 7 });
      await queue().markGranted(['run_low_started', 'run_mid_started'], now());

      const window = await queue().waiters('k', { perTenant: 10, total: 10 });
      const order = [...window].sort((a, b) => compareWithinTenant(a, b)).map((waiter) => waiter.runId);
      expect(order).toEqual(['run_high', 'run_mid_started', 'run_mid', 'run_low_started']);
      // The window is cut in that order too: one place goes to the highest.
      expect((await queue().waiters('k', { perTenant: 1, total: 10 })).map((waiter) => waiter.runId)).toEqual(['run_high']);
    });

    test.if(options.pauses)("a paused group's waiters are out of the window without holding its tenant's others out, and back once it resumes", async () => {
      const held = await park('run_held', 'k', { groupKey: 'held' });
      await park('run_free', 'k');
      await pauses().pause(tenantId, 'held', null);

      // Its own tenant's one place goes to the run after it.
      const window = await queue().waiters('k', { perTenant: 1, total: 10 });
      expect(window.map((waiter) => waiter.runId)).toEqual(['run_free']);

      await pauses().resume(tenantId, 'held');
      await queue().readmit?.([held.interruptId]);
      const back = await queue().waiters('k', { perTenant: 10, total: 10 });
      expect(back.map((waiter) => waiter.runId)).toEqual(['run_held', 'run_free']);
    });

    test.if(options.pauses)("a paused tenant's waiters are out of the window", async () => {
      await park('run_a', 'k');
      await pauses().pause(tenantId, null, 'operator');
      expect(await queue().waiters('k', { perTenant: 10, total: 10 })).toEqual([]);
    });

    test('a root granted something goes ahead of its tenant’s roots not yet started', async () => {
      await park('run_old', 'k');
      await park('run_new', 'k');
      expect((await queue().waiters('k', { perTenant: 1, total: 1 })).map((waiter) => waiter.runId)).toEqual(['run_old']);
      await queue().markGranted(['run_new'], now());
      expect((await queue().waiters('k', { perTenant: 1, total: 1 })).map((waiter) => waiter.runId)).toEqual(['run_new']);
    });

    test('the sweeper finds a key with waiters and no drain booked, but not one being drained', async () => {
      await queue().enqueue('k', null, now());
      await park('run_a', 'k');
      expect(await queue().dueDrains(now(), 10)).toEqual(['k']);
      await queue().acquireDrainLease('k', 'd1', now(), later(30_000));
      expect(await queue().dueDrains(now(), 10)).toEqual([]);
    });

    test('a waiter comes with its frame and its run’s cancel, so the drain looks nothing up', async () => {
      const a = await park('run_a', 'k');
      await park('run_b', 'k');
      await world.store.finishFrame(a.frameId, { status: 'resource_wait' });
      await world.store.updateRun('run_b', { cancelRequestedAt: new Date() });

      const waiters = await queue().waiters('k', { perTenant: 10, total: 10 });
      const of = (runId: string) => waiters.find((waiter) => waiter.runId === runId);
      expect(of('run_a')).toMatchObject({ frame: { kind: 'agent.llm', attempt: 1, status: 'resource_wait' }, cancelRequested: false });
      expect(of('run_b')).toMatchObject({ frame: { kind: 'agent.llm', attempt: 1, status: 'running' }, cancelRequested: true });
    });

    test('a waiter whose interrupt closed is gone from the window, the keys and the depth', async () => {
      const a = await park('run_a', 'k');
      await park('run_b', 'k');
      await world.store.resolveInterrupt(a.interruptId, { closed: true }, null, 'cancelled');
      await queue().removeWaiters([a.interruptId, 'int_never_parked']);

      expect((await queue().waiters('k', { perTenant: 10, total: 10 })).map((waiter) => waiter.runId)).toEqual(['run_b']);
      expect(await queue().depth()).toEqual({ tenant: 1, platform: 0 });
      await world.store.resolveInterrupt('int_run_b', { closed: true }, null, 'cancelled');
      await queue().removeWaiters(['int_run_b']);
      expect(await queue().keysWithWaiters(['k'])).toEqual([]);
    });

    test('a waiter moved to another key waits there', async () => {
      const a = await park('run_a', 'k');
      await queue().moveWaiter(a.interruptId, 'k2');
      await world.store.patchInterruptPayload(a.interruptId, { resourceKey: 'k2' });

      expect(await queue().keysWithWaiters(['k', 'k2'])).toEqual(['k2']);
      expect((await queue().waiters('k2', { perTenant: 10, total: 10 })).map((waiter) => waiter.runId)).toEqual(['run_a']);
      expect(await queue().waiters('k', { perTenant: 10, total: 10 })).toEqual([]);
    });
  });
}

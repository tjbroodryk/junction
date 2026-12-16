import { describe, expect, test } from 'bun:test';
import {
  NoopPodLiveness,
  Reaper,
  PodLifecycle,
  type RegisteredPod,
  type PodRegistry,
} from '../../src/harness/application/liveness.js';
import { harnessRuntimeFromEnv } from '../../src/harness/harness.module.js';
import { PodStopping } from '../../src/harness/domain/errors.js';
import { fenceOf } from '../../src/harness/domain/frame.js';
import { MemoryResourceGate } from '../../src/harness/infrastructure/memory/memory-resource-gate.js';
import { TENANT, must, settled, stepFrames, world, type World } from './support.js';

/** The registry without a database. */
class MemoryRegistry implements PodRegistry {
  readonly rows = new Map<string, RegisteredPod>();

  async put(input: { id: string; liveness: string; meta: Record<string, unknown> }): Promise<RegisteredPod> {
    const row = { ...input, registeredAt: new Date() };
    this.rows.set(input.id, row);
    return row;
  }

  async list(liveness: string): Promise<RegisteredPod[]> {
    return [...this.rows.values()].filter((row) => row.liveness === liveness);
  }

  async remove(pod: Pick<RegisteredPod, 'id' | 'registeredAt'>): Promise<boolean> {
    const row = this.rows.get(pod.id);
    return row !== undefined && row.registeredAt.getTime() <= pod.registeredAt.getTime() && this.rows.delete(pod.id);
  }
}

/** Starts the run's first advance without waiting for it, and returns once its model call is under way. */
async function midStep(w: World, prompt = 'go') {
  const { run } = await w.runs.start({ tenantId: TENANT, definition: { kind: 'agent', name: 'agent', model: 'primary' }, input: { prompt } });
  void w.scheduler.tick();
  for (let i = 0; i < 200 && w.model.requests.length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  expect(w.model.requests).toHaveLength(1);
  return run;
}

describe('a pod that goes', () => {
  test('hands its running step over as a retry due now, and the run finishes on the next attempt', async () => {
    const w = world([{ text: 'partial', holdUntilAborted: true }, { text: 'done' }]);
    const run = await midStep(w);

    expect(w.harness.handOver('test')).toBe(1);
    const done = await settled(w, run.id);
    expect(done.status).toBe('completed');
    expect((done.output as { text: string }).text).toBe('done ');
    const [turn] = await stepFrames(w, run.id);
    expect(turn).toMatchObject({ key: 'turn:1', status: 'completed', attempt: 2 });
    // The first attempt's partial reply is abandoned, not part of the conversation.
    const messages = await w.transcript.messages(done.conversationId as string);
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant']);
  });

  test('a step whose frame another pod reclaimed writes nothing', async () => {
    const w = world([{ text: 'partial', holdUntilAborted: true }, { text: 'done' }]);
    const run = await midStep(w);
    const running = must((await stepFrames(w, run.id))[0], 'the running frame');

    // Another pod decided this one had gone.
    expect(await w.harness.reclaimLostFrame(running, 'test')).toBe(true);
    // A second reclaim of the same attempt changes nothing.
    expect(await w.harness.reclaimLostFrame(running, 'test')).toBe(false);
    expect(await w.store.setFrameCheckpoint(running.id, { late: true }, fenceOf(running))).toBe(false);
    expect(await w.store.finishFrame(running.id, { status: 'completed', output: 'late' }, fenceOf(running))).toBeNull();

    // The original step, finally stopping, finds its fence gone and leaves no trace.
    w.harness.handOver('test');
    const done = await settled(w, run.id);
    expect(done.status).toBe('completed');
    const turn = must((await stepFrames(w, run.id))[0], 'the turn');
    expect(turn).toMatchObject({ status: 'completed', attempt: 2, checkpoint: expect.not.objectContaining({ late: true }) });
    expect(w.store.events.filter((event) => event.frameId === turn.id && event.type === 'retry_wait')).toHaveLength(1);
  });

  test('a reclaimed attempt gives back what it reserved at once, so its retry is not queued behind it', async () => {
    let built: MemoryResourceGate | null = null;
    const w = world([{ text: 'partial', holdUntilAborted: true }, { text: 'done' }], {
      gate: (clock) => (built = new MemoryResourceGate(clock, {})),
    });
    const gate = must<MemoryResourceGate>(built, 'the gate');
    const run = await midStep(w);
    const running = must((await stepFrames(w, run.id))[0], 'the running frame');
    expect(gate.openReservations()).toBe(1);

    await w.harness.reclaimLostFrame(running, 'test');
    expect(gate.openReservations()).toBe(0);
    expect(gate.log.at(-1)).toMatchObject({ kind: 'refund', reservationId: `rsv_${running.id}_1` });

    w.harness.handOver('test');
    expect((await settled(w, run.id)).status).toBe('completed');
  });

  test('is reaped: its steps become retries, its run leases are dropped and its runs woken, its registration goes', async () => {
    const w = world([{ text: 'done' }]);
    const registry = new MemoryRegistry();
    const reaper = new Reaper(w.store, registry, w.scheduler, w.harness);
    const { run } = await w.runs.start({ tenantId: TENANT, definition: { kind: 'agent', name: 'agent', model: 'primary' }, input: { prompt: 'go' } });

    // A pod elsewhere claimed the run and opened its first step, then died.
    await w.store.acquireRunLease(run.id, 'pod_gone', new Date(w.clock.now().getTime() + 60_000));
    await w.store.openFrame({ runId: run.id, tenantId: TENANT, key: 'turn:1', kind: 'agent.llm', input: { model: 'primary' }, leaseMs: 90_000, leasedBy: 'pod_gone' });
    const registered = await registry.put({ id: 'pod_gone', liveness: 'test', meta: {} });

    expect(await reaper.reap(registered)).toEqual({ frames: 1, runs: 1 });
    expect(registry.rows.size).toBe(0);
    expect((await w.store.getRun(run.id))?.leasedBy).toBeNull();

    // Without waiting for any lease: the woken run claims and finishes at once.
    const done = await settled(w, run.id);
    expect(done.status).toBe('completed');
  });

  test('a registration renewed since it was seen gone is not forgotten', async () => {
    const registry = new MemoryRegistry();
    const seen = await registry.put({ id: 'pod_back', liveness: 'test', meta: { lockKey: 1 } });
    await new Promise((resolve) => setTimeout(resolve, 2));
    await registry.put({ id: 'pod_back', liveness: 'test', meta: { lockKey: 2 } });
    await registry.remove(seen);
    expect(registry.rows.get('pod_back')?.meta).toEqual({ lockKey: 2 });
  });

  test('an advance with less time left than a step takes hands the run back with a wake, untouched', async () => {
    const w = world([{ text: 'done' }]);
    const { run } = await w.runs.start({ tenantId: TENANT, definition: { kind: 'agent', name: 'agent', model: 'primary' }, input: { prompt: 'go' } });

    // A minute left; a step is budgeted two.
    expect(await w.harness.advance(run.id, { deadline: new Date(w.clock.now().getTime() + 60_000) })).toBe('advanced');
    expect(w.model.requests).toHaveLength(0);
    expect(await stepFrames(w, run.id)).toEqual([]);
    expect((await w.store.getRun(run.id))?.leasedBy).toBeNull();

    // The wake it left runs it, with time.
    expect((await settled(w, run.id)).status).toBe('completed');
  });

  test('an advance with time to spare runs as one without a deadline', async () => {
    const w = world([{ text: 'done' }]);
    const { run } = await w.runs.start({ tenantId: TENANT, definition: { kind: 'agent', name: 'agent', model: 'primary' }, input: { prompt: 'go' } });
    await w.harness.advance(run.id, { deadline: new Date(w.clock.now().getTime() + 15 * 60_000) });
    expect((await w.store.getRun(run.id))?.status).toBe('completed');
  });

  test('with lease liveness a pod neither registers nor asks after the others', async () => {
    const w = world([]);
    const registry = new MemoryRegistry();
    const lifecycle = new PodLifecycle(w.harness, new Reaper(w.store, registry, w.scheduler, w.harness), w.harness.podId, new NoopPodLiveness(), registry, w.scheduler, {
      checkEveryMs: 10,
      graceMs: 100,
    });
    lifecycle.onApplicationBootstrap();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(registry.rows.size).toBe(0);
    expect(await lifecycle.check()).toBe(0);
    await lifecycle.beforeApplicationShutdown();
  });

  test('leases and the advance budget come from the environment', () => {
    const { timing } = harnessRuntimeFromEnv({ JUNCTION_RUN_LEASE_MS: '20000', JUNCTION_FRAME_LEASE_MS: '30000', JUNCTION_ADVANCE_BUDGET_MS: '300000' });
    expect(timing).toEqual({ runLeaseMs: 20_000, frameLeaseMs: 30_000, advanceBudgetMs: 300_000 });
    expect(harnessRuntimeFromEnv({}).timing).toEqual({ runLeaseMs: 60_000, frameLeaseMs: 90_000, advanceBudgetMs: 120_000 });
  });

  test("how many statements of workers' answers a pod has out comes from the environment", () => {
    expect(harnessRuntimeFromEnv({ JUNCTION_RESOLVE_BATCHES: '6' }).resolveBatches).toEqual({ concurrency: 6, maxBatch: 20, maxWaitMs: 5, waitFrom: 3 });
    expect(harnessRuntimeFromEnv({ JUNCTION_RESOLVE_BATCH_MAX: '50', JUNCTION_RESOLVE_BATCH_WAIT_MS: '0' }).resolveBatches).toEqual({ concurrency: 12, maxBatch: 50, maxWaitMs: 0, waitFrom: 6 });
    expect(harnessRuntimeFromEnv({ JUNCTION_RESOLVE_BATCH_WAIT_FROM: '2' }).resolveBatches.waitFrom).toBe(2);
    expect(harnessRuntimeFromEnv({}).resolveBatches.concurrency).toBe(12);
    // Not the default: a setting that does not parse is a boot refused, naming it.
    expect(() => harnessRuntimeFromEnv({ JUNCTION_RESOLVE_BATCHES: 'lots' })).toThrow('JUNCTION_RESOLVE_BATCHES is "lots"');
  });

  test('draining refuses new advances, so the scheduler delivers them elsewhere', async () => {
    const w = world([{ text: 'done' }]);
    const { run } = await w.runs.start({ tenantId: TENANT, definition: { kind: 'agent', name: 'agent', model: 'primary' }, input: { prompt: 'go' } });
    expect(await w.harness.shutdown(1_000)).toEqual({ handedOver: 0 });
    await expect(w.harness.advance(run.id)).rejects.toBeInstanceOf(PodStopping);
  });

  test('draining past the grace period hands the step over and the run back', async () => {
    const w = world([{ text: 'partial', holdUntilAborted: true }]);
    const run = await midStep(w);
    expect(await w.harness.shutdown(20)).toEqual({ handedOver: 1 });
    const [turn] = await stepFrames(w, run.id);
    expect(turn).toMatchObject({ status: 'retry_wait', attempt: 1, leasedBy: null });
    expect((await w.store.getRun(run.id))?.leasedBy).toBeNull();
  });
});

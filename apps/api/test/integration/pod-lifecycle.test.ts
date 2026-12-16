import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { Reaper, PodLifecycle, type PodLiveness } from '../../src/harness/application/liveness.js';
import { PostgresHeartbeatLiveness } from '../../src/harness/infrastructure/postgres/postgres-heartbeat-liveness.js';
import { PostgresPodLiveness } from '../../src/harness/infrastructure/postgres/postgres-pod-liveness.js';
import { PostgresPodRegistry } from '../../src/harness/infrastructure/postgres/postgres-pod-registry.js';
import { TENANT, settled, world } from '../harness/support.js';
import { TEST_URL, closeTestPool, testDb, truncateAll } from '../support/database.js';

/**
 * The whole path a crash takes, with each Postgres liveness: a pod holding
 * a run and a step dies, the survivor's next check finds it gone, reaps it,
 * and the run carries on without waiting out a lease.
 */
const livenesses: [string, () => PodLiveness][] = [
  ['postgres', () => new PostgresPodLiveness(TEST_URL, testDb() as never)],
  ['heartbeat', () => new PostgresHeartbeatLiveness(testDb() as never, { ttlMs: 2_000 })],
];

afterAll(closeTestPool);

for (const [kind, make] of livenesses) {
  describe(`a pod that crashes mid-step, with ${kind} liveness`, () => {
    beforeEach(truncateAll);

    test('is reaped by the next check, and its run carries on at once', async () => {
      const w = world([{ text: 'done' }]);
      const registry = new PostgresPodRegistry(testDb() as never);
      const reaper = new Reaper(w.store, registry, w.scheduler, w.harness);
      const survivor = new PodLifecycle(w.harness, reaper, w.harness.podId, make(), registry, w.scheduler, {
        checkEveryMs: 60_000,
        graceMs: 1_000,
      });
      survivor.onApplicationBootstrap();

      // The victim registers as any pod would, then claims a run and opens its step.
      const victimId = 'pod_victim';
      const victim = make();
      const meta = await victim.start(victimId, { departed: () => {}, lost: () => {}, restored: () => {} });
      await registry.put({ id: victimId, liveness: kind, meta });
      const { run } = await w.runs.start({ tenantId: TENANT, definition: { kind: 'agent', name: 'agent', model: 'primary' }, input: { prompt: 'go' } });
      await w.store.acquireRunLease(run.id, victimId, new Date(Date.now() + 60_000));
      await w.store.openFrame({ runId: run.id, tenantId: TENANT, key: 'turn:1', kind: 'agent.llm', input: { model: 'primary' }, leaseMs: 90_000, leasedBy: victimId });

      // Alive: the check leaves it alone.
      await waitForRegistration(registry, kind);
      expect(await survivor.check()).toBe(0);

      // Its session dies, or its heartbeat stops, as when the pod is killed.
      await victim.stop();
      expect(await survivor.check()).toBe(1);
      expect((await registry.list(kind)).map((pod) => pod.id)).not.toContain(victimId);

      const done = await settled(w, run.id);
      expect(done.status).toBe('completed');
      const [turn] = await w.store.listFrames(run.id);
      expect(turn).toMatchObject({ status: 'completed', attempt: 2 });

      await survivor.beforeApplicationShutdown();
      expect((await testDb().execute(sql`SELECT count(*)::int AS n FROM pod`)).rows).toEqual([{ n: 0 }]);
    });
  });
}

/** The survivor registers in the background; checks do nothing until it has. */
async function waitForRegistration(registry: PostgresPodRegistry, kind: string): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    if ((await registry.list(kind)).length >= 2) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('the survivor never registered');
}

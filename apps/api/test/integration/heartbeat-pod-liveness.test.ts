import { describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import type { LivenessEvents } from '../../src/harness/application/liveness.js';
import { PostgresHeartbeatLiveness } from '../../src/harness/infrastructure/postgres/postgres-heartbeat-liveness.js';
import { newPodId } from '../../src/kernel/index.js';
import { podLivenessContract } from '../harness/pod-liveness-contract.js';
import { closeTestPool, testDb } from '../support/database.js';

podLivenessContract('heartbeat', async () => ({
  make: () => new PostgresHeartbeatLiveness(testDb() as never, { ttlMs: 2_000 }),
  // A dead pod is one whose row went stale; removing it is the same without waiting out the TTL.
  kill: async (podId) => {
    await testDb().execute(sql`DELETE FROM pod_heartbeat WHERE pod_id = ${podId}`);
  },
  pushes: false,
  close: closeTestPool,
}));

describe('heartbeat claims', () => {
  const events: LivenessEvents = { departed: () => undefined, lost: () => undefined, restored: () => undefined };

  test('of watchers checking a stale pod at once, exactly one is told it has gone, and a stalled pod finds out it lost', async () => {
    const make = () => new PostgresHeartbeatLiveness(testDb() as never, { ttlMs: 1_000 });
    const watchers = await Promise.all(
      Array.from({ length: 6 }, async () => {
        const adapter = make();
        await adapter.start(newPodId(), events);
        return adapter;
      }),
    );
    const victimId = newPodId();
    let lost = 0;
    const victim = make();
    const meta = await victim.start(victimId, { ...events, lost: () => (lost += 1) });
    // Stalled, not stopped: no more beats, and the row left as it was.
    clearInterval((victim as unknown as { timer: ReturnType<typeof setInterval> }).timer);
    await testDb().execute(sql`UPDATE pod_heartbeat SET beat_at = now() - interval '2 seconds' WHERE pod_id = ${victimId}`);

    const registration = { id: victimId, liveness: 'heartbeat', meta, registeredAt: new Date() };
    const answers = await Promise.all(watchers.map((watcher) => watcher.departed([registration])));
    expect(answers.flat()).toEqual([victimId]);
    // Claimed, and fresh for a TTL: nobody else claims it meanwhile.
    expect(await watchers[0]?.departed([registration])).toEqual([]);

    await (victim as unknown as { tick(e: typeof events): Promise<void> }).tick({ ...events, lost: () => (lost += 1) });
    expect(lost).toBe(1);
    await Promise.all([...watchers, victim].map((adapter) => adapter.stop()));
  });
});

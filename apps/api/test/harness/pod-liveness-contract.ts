import { afterAll, describe, expect, test } from 'bun:test';
import type { LivenessEvents, RegisteredPod, PodLiveness } from '../../src/harness/application/liveness.js';
import { newPodId } from '../../src/kernel/index.js';

export interface LivenessFixture {
  /** A fresh adapter, as a separate pod would have. */
  make(): PodLiveness;
  /** Severs a pod's connection from the backend's side, as a crash or a lost host would. */
  kill(podId: string): Promise<void>;
  /** Whether departures also arrive as `departed` events. */
  pushes: boolean;
  close(): Promise<void>;
}

/** What every liveness adapter promises, run against each backend. */
export function podLivenessContract(name: string, setup: () => Promise<LivenessFixture>): void {
  describe(`pod liveness contract: ${name}`, () => {
    let fixture: LivenessFixture | null = null;
    const started: PodLiveness[] = [];
    const get = async () => (fixture ??= await setup());

    afterAll(async () => {
      await Promise.all(started.map((adapter) => adapter.stop()));
      await fixture?.close();
    });

    const pod = async (id: string) => {
      const adapter = (await get()).make();
      started.push(adapter);
      const seen = { departed: [] as string[], lost: 0, restored: [] as Record<string, unknown>[] };
      const events: LivenessEvents = {
        departed: (gone) => seen.departed.push(gone),
        lost: () => {
          seen.lost += 1;
        },
        restored: (meta) => seen.restored.push(meta),
      };
      const meta = await adapter.start(id, events);
      const registered = (m: Record<string, unknown>): RegisteredPod => ({ id, liveness: adapter.kind, meta: m, registeredAt: new Date() });
      return { adapter, seen, registration: registered(meta), registered };
    };

    const id = () => newPodId();

    test('a live pod is not departed; one that stops is, at once', async () => {
      const watcher = await pod(id());
      const other = await pod(id());
      expect(await watcher.adapter.departed([other.registration])).toEqual([]);
      await other.adapter.stop();
      expect(await watcher.adapter.departed([other.registration])).toEqual([other.registration.id]);
    });

    test('a pod whose connection is killed is departed within seconds, is told it lost its liveness, and comes back under new meta', async () => {
      const watcher = await pod(id());
      const victimId = id();
      const victim = await pod(victimId);
      await (await get()).kill(victimId);

      await eventually(async () => expect(await watcher.adapter.departed([victim.registration])).toEqual([victimId]));
      await eventually(async () => expect(victim.seen.lost).toBe(1));
      // It reconnects on its own and proves itself again under what `restored` carries.
      await eventually(async () => expect(victim.seen.restored).toHaveLength(1), 10_000);
      const [restored = {}] = victim.seen.restored;
      expect(await watcher.adapter.departed([victim.registered(restored)])).toEqual([]);
    }, TIMEOUT_MS);

    test('departures are pushed, when the backend can', async () => {
      const f = await get();
      if (!f.pushes) return;
      const watcher = await pod(id());
      const victimId = id();
      await pod(victimId);
      await f.kill(victimId);
      await eventually(async () => expect(watcher.seen.departed).toContain(victimId), 3_000);
    }, TIMEOUT_MS);
  });
}

/** Reconnecting is part of what is tested, and takes its backoff. */
const TIMEOUT_MS = 20_000;

async function eventually(check: () => Promise<void>, withinMs = 5_000): Promise<void> {
  const until = Date.now() + withinMs;
  for (;;) {
    try {
      await check();
      return;
    } catch (error) {
      if (Date.now() > until) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

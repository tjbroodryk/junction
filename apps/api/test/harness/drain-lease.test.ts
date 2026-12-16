import { describe, expect, test } from 'bun:test';
import type { FakeClock } from '../../src/kernel/fake-clock.js';
import type { LapsedReservation, ResourceGate, ResourceRequest, ResourceVerdict } from '../../src/harness/application/ports.js';
import { TENANT, world, type World } from './support.js';

const KEY = 'k';
/** The drain's take batch. */
const BATCH = 200;
/** More than one batch of takes, so the lease is looked at again mid-pass. */
const WAITERS = BATCH + 10;

/** Refuses until told to grant; each grant can do something to the world first, as a slow database would. */
class SlowGate implements ResourceGate {
  granting = false;
  onGrant: (count: number) => void = () => {};
  private granted = 0;

  constructor(private readonly clock: FakeClock) {}

  async acquire(request: ResourceRequest): Promise<ResourceVerdict> {
    if (!this.granting) return { outcome: 'parked', readyAt: new Date(this.clock.now().getTime() + 3_600_000), resourceKey: KEY };
    this.granted += 1;
    this.onGrant(this.granted);
    return { outcome: 'granted', reservationId: `rsv_${request.frame.id}_${request.frame.attempt}`, notBefore: new Date(0) };
  }

  async settle(): Promise<void> {}
  async refund(): Promise<void> {}
  async listLapsed(): Promise<LapsedReservation[]> {
    return [];
  }
  async renew(): Promise<void> {}
  async lapse(): Promise<void> {}
  async openReservation(): Promise<null> {
    return null;
  }
}

async function parked(): Promise<{ w: World; gate: SlowGate }> {
  let gate: SlowGate | undefined;
  const w = world([], { gate: (clock) => (gate = new SlowGate(clock)) });
  for (let i = 0; i < WAITERS; i += 1) {
    await w.runs.start({ tenantId: TENANT, definition: { kind: 'agent', name: 'agent', model: 'primary', compaction: 'off' }, input: 'go' });
  }
  await w.scheduler.settle();
  expect(await w.queue.depth()).toEqual({ tenant: WAITERS, platform: 0 });
  gate!.granting = true;
  return { w, gate: gate! };
}

describe('the drain lease', () => {
  test('a pass that runs long renews its lease rather than letting the key go mid-pass', async () => {
    const { w, gate } = await parked();
    const renewals: Date[] = [];
    const renew = w.queue.renew.bind(w.queue);
    w.queue.renew = async (key, drainer, until) => {
      renewals.push(until);
      return renew(key, drainer, until);
    };
    // A second a take: the first batch alone outlasts half the lease.
    gate.onGrant = () => w.clock.advance(1_000);

    const result = await w.drains.drain(KEY);
    expect(result.granted).toBe(WAITERS);
    expect(renewals).toHaveLength(1);
  });

  test('a pass whose lease went to another drainer stops, and leaves the key to it', async () => {
    const { w, gate } = await parked();
    // During the first batch the lease runs out and another drainer takes the key.
    gate.onGrant = (count) => {
      if (count !== 1) return;
      w.clock.advance(31_000);
      void w.queue.acquireDrainLease(KEY, 'thief', w.clock.now(), new Date(w.clock.now().getTime() + 30_000));
    };

    const result = await w.drains.drain(KEY);
    // The batch it was in finishes; the next one is never taken.
    expect(result.granted).toBe(BATCH);
    // Still the thief's: the pass let go of nothing it no longer held.
    expect(await w.queue.renew(KEY, 'thief', new Date(w.clock.now().getTime() + 30_000))).toBe(true);
  });
});

import { describe, expect, test } from 'bun:test';
import { limitsSim } from './sim.js';

const KEY = 'platform::llm::anthropic::claude-sonnet-5-5::api-call';
/** One step per one-second slot. */
const ONE_PER_SLOT = { [KEY]: { capacity: 1, refillAmount: 1, refillPeriodMs: 1_000 } };

describe('fair drain: the orders in the plan', () => {
  test('A queues 8, B 2, C arrives after the fourth grant: B and C are not stuck behind A', async () => {
    const sim = limitsSim({ keys: ONE_PER_SLOT });
    const a = sim.tenant('A');
    const b = sim.tenant('B');
    const c = sim.tenant('C');
    sim.at(0, async () => {
      for (let i = 0; i < 8; i += 1) await a.root(1);
      for (let i = 0; i < 2; i += 1) await b.root(1);
    });
    sim.at(3_500, () => c.root(1));

    const log = await sim.run({ forMs: 20_000 });

    // A's first step found the key free and took it before anyone queued, so
    // that slot is not charged to A's share; after it, A and B alternate, and
    // C, arriving with tags clamped to the pool's virtual time, goes in the
    // first slot that does not belong to a tenant who was already level.
    expect(log.order()).toBe('AABABCAAAAA');
  });

  test('the same workload first come first served: B and C wait for all of A', async () => {
    const sim = limitsSim({ keys: ONE_PER_SLOT, order: 'fifo' });
    const a = sim.tenant('A');
    const b = sim.tenant('B');
    const c = sim.tenant('C');
    sim.at(0, async () => {
      for (let i = 0; i < 8; i += 1) await a.root(1);
      for (let i = 0; i < 2; i += 1) await b.root(1);
    });
    sim.at(3_500, () => c.root(1));

    const log = await sim.run({ forMs: 20_000 });
    expect(log.order()).toBe('AAAAAAAABBC');
  });

  test('four runs of three steps go deep: each run finishes before the next starts', async () => {
    const sim = limitsSim({ keys: ONE_PER_SLOT });
    const a = sim.tenant('A');
    sim.at(0, async () => {
      for (let i = 0; i < 4; i += 1) await a.root(3);
    });

    const log = await sim.run({ forMs: 20_000 });

    const runs = log.grants.map((grant) => sim.rootsOf('A').indexOf(grant.rootId) + 1).join('');
    expect(runs).toBe('111222333444');
    // A finished run every three slots rather than all of them at the end.
    expect(log.firstFinished('A')).toBe(log.start + 2_000);
  });

  test('an interactive step goes ahead of its own tenant\'s backfill', async () => {
    const sim = limitsSim({ keys: ONE_PER_SLOT });
    const a = sim.tenant('A');
    a.backfill({ roots: 20, stepsPerRoot: 1, latencyMs: 0 });
    a.interactive({ ratePerSec: 1, latencyMs: 0, startAtMs: 5_500, untilMs: 5_600 });

    const log = await sim.run({ forMs: 30_000 });
    const chat = log.grants.find((grant) => grant.interactive);
    expect(chat?.at).toBe(log.start + 6_000);
  });

  test("A's backlog is deeper than a drain loads at once: B, queued behind all of it, still goes second", async () => {
    const sim = limitsSim({ keys: ONE_PER_SLOT });
    const a = sim.tenant('A');
    const b = sim.tenant('B');
    sim.at(0, async () => {
      for (let i = 0; i < 2_100; i += 1) await a.root(1);
      await b.root(1);
    });

    const log = await sim.run({ forMs: 4_000 });
    expect(log.order()).toBe('AABAA');
  });

  test("a waiter refused by its tenant's own limit moves to that key and stops holding up the shared one", async () => {
    const sim = limitsSim({ keys: ONE_PER_SLOT });
    // A may take one step a minute of its own, however free the shared key is.
    const a = sim.tenant('A', { ownKey: { capacity: 1, refillAmount: 1, refillPeriodMs: 60_000 } });
    const b = sim.tenant('B');
    sim.at(0, async () => {
      for (let i = 0; i < 3; i += 1) await a.root(1);
      for (let i = 0; i < 3; i += 1) await b.root(1);
    });

    const log = await sim.run({ forMs: 10_000 });
    // After A's one step, the shared key serves B every slot; A's other two
    // sit on `A::own-limit` until it refills.
    expect(log.order()).toBe('ABBB');
    expect(await sim.parked()).toBe(2);
    expect([...sim.queue.queues.keys()]).toContain('A::own-limit');
  });
});

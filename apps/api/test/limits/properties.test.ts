import { describe, expect, test } from 'bun:test';
import { limitsSim } from './sim.js';

const KEY = 'platform::llm::anthropic::claude-sonnet-5-5::api-call';
/** Ten steps a second, refilled one every 100 ms. */
const TEN_PER_SEC = { [KEY]: { capacity: 10, refillAmount: 1, refillPeriodMs: 100 } };
const TOKENS = 'platform::llm::anthropic::claude-sonnet-5-5::input-tokens';
// Simulated minutes against the real store take 8–20 s of wall clock each,
// several times bun's 5 s default.
const SIM_TIMEOUT_MS = 60_000;

/**
 * The properties in `docs/metering-tests.md`, layer 1. Each scenario that has
 * a naive counterpart also runs first come first served, so a regression
 * shows as the fair numbers drifting towards the naive ones.
 */
describe('limits properties', () => {
  test('saturation: a backlog far beyond capacity uses it, and never more than it', async () => {
    const sim = limitsSim({ keys: TEN_PER_SEC });
    sim.tenant('A').backfill({ roots: 400, stepsPerRoot: 3, latencyMs: 2_000 });

    // 1 200 steps at ten a second, with room for the last ones to finish.
    const log = await sim.run({ forMs: 150_000 });

    expect(log.utilization(KEY)).toBeGreaterThan(0.95);
    const window = log.busiestWindow(KEY, 10_000);
    expect(window.charged).toBeLessThanOrEqual(window.allowed);
    expect(log.grants).toHaveLength(1_200);
    expect(log.parkedAtEnd).toBe(0);
    expect(log.openReservations).toBe(0);
  }, SIM_TIMEOUT_MS);

  test('noisy neighbour: B chats through A\'s backfill and C gets its turn on arrival', async () => {
    const run = async (order: 'fair' | 'fifo') => {
      const sim = limitsSim({ seed: 7, keys: TEN_PER_SEC, order });
      sim.tenant('A').backfill({ roots: 1_000, stepsPerRoot: 3, latencyMs: 2_000 });
      sim.tenant('B').interactive({ ratePerSec: 1, latencyMs: 1_000, untilMs: 120_000 });
      sim.tenant('C').backfill({ roots: 50, stepsPerRoot: 3, latencyMs: 2_000, startAtMs: 60_000 });
      return sim.run({ forMs: 120_000 });
    };
    const fair = await run('fair');
    const fifo = await run('fifo');

    expect(fair.utilization(KEY)).toBeGreaterThan(0.95);
    // B asks for far less than its share, so it barely waits.
    expect(fair.waitP(B, 0.95)).toBeLessThanOrEqual(1_000);
    expect(fifo.waitP(B, 0.95)).toBeGreaterThan(30_000);
    // C's first step goes within a round of the drain seeing it.
    expect(fair.firstGrant('C')! - (fair.start + 60_000)).toBeLessThanOrEqual(1_000);
    // A and C split what B leaves evenly, never further apart than one step each.
    expect(fair.jain(['A', 'C'], KEY)).toBeGreaterThan(0.99);
    expect(fair.maxLag('A', 'C', KEY)).toBeLessThanOrEqual(2);
    expect(fifo.jain(['A', 'C'], KEY)).toBeLessThan(0.9);
  }, SIM_TIMEOUT_MS);

  test('isolation: B\'s wait does not grow with the size of A\'s backlog', async () => {
    const wait = async (roots: number) => {
      const sim = limitsSim({ seed: 3, keys: TEN_PER_SEC });
      sim.tenant('A').backfill({ roots, stepsPerRoot: 1, latencyMs: 1_000 });
      sim.tenant('B').interactive({ ratePerSec: 1, latencyMs: 500, untilMs: 60_000 });
      return (await sim.run({ forMs: 60_000 })).waitP(B, 0.95);
    };
    const small = await wait(20);
    const large = await wait(5_000);
    expect(large - small).toBeLessThanOrEqual(1_000);
  }, SIM_TIMEOUT_MS);

  test('unequal costs: fair in the key\'s own unit, not in requests', async () => {
    const sim = limitsSim({ keys: { [TOKENS]: { capacity: 20_000, refillAmount: 2_000, refillPeriodMs: 100 } } });
    sim.tenant('A').backfill({ roots: 300, stepsPerRoot: 1, latencyMs: 1_000, cost: 10_000 });
    sim.tenant('B').backfill({ roots: 3_000, stepsPerRoot: 1, latencyMs: 1_000, cost: 500 });

    const log = await sim.run({ forMs: 60_000 });

    expect(log.jain(['A', 'B'], TOKENS)).toBeGreaterThan(0.99);
    expect(log.maxLag('A', 'B', TOKENS)).toBeLessThanOrEqual(10_000 + 500);
    const requests = (tenant: string) => log.grants.filter((grant) => grant.tenant === tenant).length;
    expect(requests('B')).toBeGreaterThan(requests('A') * 10);
  }, SIM_TIMEOUT_MS);

  test('backfill: deep finishes roots steadily; wide finishes none until the end', async () => {
    const run = async (order: 'fair' | 'fifo') => {
      const sim = limitsSim({ keys: TEN_PER_SEC, order });
      sim.tenant('A').backfill({ roots: 200, stepsPerRoot: 5, latencyMs: 2_000 });
      return sim.run({ forMs: 150_000 });
    };
    const deep = await run('fair');
    const wide = await run('fifo');

    // One root is five steps; with ten grants a second and two seconds of
    // latency per step, the first lands after about five step-latencies.
    expect(deep.firstFinished('A')! - deep.start).toBeLessThanOrEqual(15_000);
    expect(wide.firstFinished('A')! - wide.start).toBeGreaterThan(60_000);
    // Half way through, deep has finished a steady share; wide almost nothing.
    const half = deep.start + 50_000;
    expect(deep.finishedBy('A', half)).toBeGreaterThan(60);
    expect(wide.finishedBy('A', half)).toBeLessThan(10);
    // The same total either way.
    expect(deep.finishedBy('A', deep.end)).toBe(200);
    expect(wide.finishedBy('A', wide.end)).toBe(200);
  }, SIM_TIMEOUT_MS);

  test('churn: runs cancelled while queued or granted leave nothing open and the key whole', async () => {
    const sim = limitsSim({ seed: 11, keys: TEN_PER_SEC });
    sim.tenant('A').backfill({ roots: 200, stepsPerRoot: 3, latencyMs: 1_000 });
    sim.tenant('B').backfill({ roots: 200, stepsPerRoot: 3, latencyMs: 1_000 });
    // Every third root of each, at a moment when some are parked and some
    // granted but not yet run.
    for (const at of [5_000, 15_000, 25_000]) {
      sim.at(at, async () => {
        for (const tenant of ['A', 'B']) {
          for (const [index, rootId] of sim.rootsOf(tenant).entries()) if (index % 3 === 0) await sim.cancel(rootId);
        }
      });
    }

    const log = await sim.run({ forMs: 180_000 });

    expect(log.parkedAtEnd).toBe(0);
    expect(log.openReservations).toBe(0);
    expect(sim.gate.available(KEY)).toBe(10);
  }, SIM_TIMEOUT_MS);

  test('weights: tenants at 1 and 3 share 1 : 3', async () => {
    const sim = limitsSim({ keys: TEN_PER_SEC });
    sim.tenant('A', { weight: 1 }).backfill({ roots: 2_000, stepsPerRoot: 1, latencyMs: 500 });
    sim.tenant('B', { weight: 3 }).backfill({ roots: 2_000, stepsPerRoot: 1, latencyMs: 500 });

    const log = await sim.run({ forMs: 60_000 });

    // Service while both wait, so A's grants before B had asked do not count.
    const [a, b] = log.shares(['A', 'B'], KEY).map((weighted, index) => weighted * [1, 3][index]!);
    expect(b! / a!).toBeCloseTo(3, 1);
    expect(log.jain(['A', 'B'], KEY)).toBeGreaterThan(0.99);
  }, SIM_TIMEOUT_MS);
});

const B = 'B';

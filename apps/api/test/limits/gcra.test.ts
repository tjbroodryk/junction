import { describe, expect, test } from 'bun:test';
import { book, refunded, settled, type KeyPolicy, type KeyState } from '../../src/limits/domain/gcra.js';
import { TakeOutcome } from '../../src/limits/domain/verdict.js';

const rate = (capacity: number, refillAmount: number, refillPeriodMs: number, horizonMs = 1e12): KeyPolicy => ({
  capacity,
  refillAmount,
  refillPeriodMs,
  returnsOnRelease: false,
  horizonMs,
});

/** A small seeded generator, so a failure replays. */
function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1664525 + 1013904223) % 4294967296;
    return state / 4294967296;
  };
}

/** The most booked into any window of `windowMs`, over bookings sorted by time. */
function busiest(bookings: { at: number; cost: number }[], windowMs: number): number {
  let most = 0;
  let sum = 0;
  let start = 0;
  for (let end = 0; end < bookings.length; end += 1) {
    sum += bookings[end]!.cost;
    while (bookings[end]!.at - bookings[start]!.at >= windowMs) sum -= bookings[start++]!.cost;
    most = Math.max(most, sum);
  }
  return most;
}

describe('GCRA', () => {
  test('an idle key admits its whole capacity at once, then one unit per period', () => {
    const policy = rate(3, 1, 1_000);
    let states = new Map<string, KeyState>();
    const ats: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      const booking = book(0, [{ resourceKey: 'k', cost: 1, policy }], states);
      if (booking.outcome !== TakeOutcome.Granted) throw new Error(booking.outcome);
      ats.push(booking.at);
      states = booking.states;
    }
    expect(ats).toEqual([0, 0, 0, 1_000, 2_000]);
  });

  test('random traffic never exceeds capacity plus rate times any window', () => {
    for (let seed = 1; seed <= 40; seed += 1) {
      const next = random(seed);
      const capacity = 1 + Math.floor(next() * 20);
      const policy = rate(capacity, 1 + Math.floor(next() * 5), 100 + Math.floor(next() * 900));
      const perUnitMs = policy.refillPeriodMs / policy.refillAmount;
      let states = new Map<string, KeyState>();
      let now = 0;
      const bookings: { at: number; cost: number }[] = [];
      for (let i = 0; i < 400; i += 1) {
        now += Math.floor(next() * 3 * perUnitMs);
        const cost = 1 + Math.floor(next() * capacity);
        const booking = book(now, [{ resourceKey: 'k', cost, policy }], states);
        if (booking.outcome !== TakeOutcome.Granted) throw new Error(`seed ${seed}: ${booking.outcome}`);
        expect(booking.at).toBeGreaterThanOrEqual(now);
        bookings.push({ at: booking.at, cost });
        states = booking.states;
      }
      bookings.sort((a, b) => a.at - b.at);
      for (const windowMs of [1, perUnitMs, 5 * perUnitMs, 50 * perUnitMs]) {
        expect(busiest(bookings, windowMs)).toBeLessThanOrEqual(capacity + (windowMs / perUnitMs) + 1e-9);
      }
    }
  });

  test('several keys book at the latest of their times, and each stays within its own limit', () => {
    const fast = rate(10, 10, 1_000);
    const slow = rate(2, 1, 1_000);
    let states = new Map<string, KeyState>();
    const ats: number[] = [];
    for (let i = 0; i < 4; i += 1) {
      const booking = book(0, [{ resourceKey: 'fast', cost: 1, policy: fast }, { resourceKey: 'slow', cost: 1, policy: slow }], states);
      if (booking.outcome !== TakeOutcome.Granted) throw new Error(booking.outcome);
      ats.push(booking.at);
      states = booking.states;
    }
    // `slow` decides: two at once, then one a second.
    expect(ats).toEqual([0, 0, 1_000, 2_000]);
  });

  test('past the horizon nothing is booked, and the answer says when it would be', () => {
    const policy = rate(1, 1, 1_000, 2_500);
    let states = new Map<string, KeyState>();
    for (const expected of [0, 1_000, 2_000]) {
      const booking = book(0, [{ resourceKey: 'k', cost: 1, policy }], states);
      if (booking.outcome !== TakeOutcome.Granted) throw new Error(booking.outcome);
      expect(booking.at).toBe(expected);
      states = booking.states;
    }
    // The next would run at 3 000, half a second past the horizon.
    expect(book(0, [{ resourceKey: 'k', cost: 1, policy }], states)).toEqual({ outcome: TakeOutcome.Throttled, resourceKey: 'k', readyAt: 500 });
    expect(book(500, [{ resourceKey: 'k', cost: 1, policy }], states)).toMatchObject({ outcome: TakeOutcome.Granted, at: 3_000 });
  });

  test('a cost above capacity is impossible; a key without a policy is never limited', () => {
    expect(book(0, [{ resourceKey: 'k', cost: 4, policy: rate(3, 1, 1_000) }], new Map())).toEqual({ outcome: TakeOutcome.Impossible, resourceKey: 'k', cost: 4, capacity: 3 });
    expect(book(0, [{ resourceKey: 'free', cost: 1e9, policy: null }], new Map())).toMatchObject({ outcome: TakeOutcome.Granted, at: 0 });
  });

  test('a concurrency key counts what is in use and gives a release back whole', () => {
    const slots: KeyPolicy = { capacity: 2, refillAmount: 0, refillPeriodMs: 1_000, returnsOnRelease: true, horizonMs: 0 };
    let states = new Map<string, KeyState>();
    for (let i = 0; i < 2; i += 1) {
      const booking = book(0, [{ resourceKey: 's', cost: 1, policy: slots }], states);
      if (booking.outcome !== TakeOutcome.Granted) throw new Error(booking.outcome);
      states = booking.states;
    }
    expect(book(0, [{ resourceKey: 's', cost: 1, policy: slots }], states).outcome).toBe(TakeOutcome.Throttled);
    states.set('s', settled(0, slots, states.get('s')!, 1, 7));
    expect(book(0, [{ resourceKey: 's', cost: 1, policy: slots }], states).outcome).toBe(TakeOutcome.Granted);
  });

  test('a settle under the estimate gives the difference back; over it, charges the rest now; a refund gives all back', () => {
    const policy = rate(4, 1, 1_000);
    const taken = book(0, [{ resourceKey: 'k', cost: 4, policy }], new Map());
    if (taken.outcome !== TakeOutcome.Granted) throw new Error(taken.outcome);
    const after = taken.states.get('k')!;
    // Used one of four: three back, so three more fit at once.
    const under = settled(0, policy, after, 4, 1);
    expect(book(0, [{ resourceKey: 'k', cost: 3, policy }], new Map([['k', under]]))).toMatchObject({ outcome: TakeOutcome.Granted, at: 0 });
    // Used six of four: two more charged, so the next unit waits for them.
    const over = settled(0, policy, after, 4, 6);
    expect(book(0, [{ resourceKey: 'k', cost: 1, policy }], new Map([['k', over]]))).toMatchObject({ outcome: TakeOutcome.Granted, at: 3_000 });
    expect(book(0, [{ resourceKey: 'k', cost: 4, policy }], new Map([['k', refunded(policy, after, 4)]]))).toMatchObject({ outcome: TakeOutcome.Granted, at: 0 });
  });
});

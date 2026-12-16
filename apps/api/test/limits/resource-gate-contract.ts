import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import type { ResourceGate, ResourceVerdict } from '../../src/harness/application/ports.js';
import type { ResourceClaim } from '../../src/harness/domain/resources.js';
import type { PolicySpec } from '../../src/limits/domain/policy.js';

/** One limiter under test: Postgres with real time, or memory with a fake clock. */
export interface ResourceGateUnderTest {
  gate: ResourceGate;
  /** A key a tenant owns, so the Postgres side finds a policy under that owner. */
  key(name: string): string;
  policy(key: string, policy: Omit<PolicySpec, 'pattern'>): Promise<void>;
  /** Lets time pass: a fake clock moves, a real one is slept on. */
  wait(ms: number): Promise<void>;
  now(): number;
  reset(): Promise<void>;
  close(): Promise<void>;
}

let frames = 0;

/** Short, so a real clock can watch a lease run out. Both limiters are built with it. */
export const LEASE_MS = 400;

/**
 * What `MemoryResourceGate` promises to share with `rate-limit-store.sql.ts`
 * (and the Redis store's scripts). The simulation measures the memory one, so
 * a number it reports is only worth something while all pass this.
 *
 * Periods are long enough that a real clock's jitter cannot change an answer.
 */
export function resourceGateContract(name: string, make: () => Promise<ResourceGateUnderTest>) {
  describe(`resource gate contract: ${name}`, () => {
    let limiter: ResourceGateUnderTest;

    beforeEach(async () => {
      limiter ??= await make();
      await limiter.reset();
    });

    afterAll(async () => {
      await limiter?.close();
    });

    const ask = (claims: ResourceClaim[], frame?: string): Promise<ResourceVerdict> => {
      frames += 1;
      return limiter.gate.acquire({
        run: { tenantId: 'ten_test0000000000000000' } as never,
        frame: { id: frame ?? `frm_contract${frames}`, attempt: 1, kind: 'agent.llm' } as never,
        claims,
      });
    };
    const claim = (key: string, estimate: number): ResourceClaim => ({ key, meter: key, estimate });

    test('takes every key or none', async () => {
      const a = limiter.key('contract::a');
      const b = limiter.key('contract::b');
      await limiter.policy(a, { capacity: 2, refillAmount: 1, refillPeriodMs: 60_000 });
      await limiter.policy(b, { capacity: 1, refillAmount: 1, refillPeriodMs: 60_000 });

      expect((await ask([claim(b, 1)])).outcome).toBe('granted');
      const refused = await ask([claim(a, 2), claim(b, 1)]);
      expect(refused).toMatchObject({ outcome: 'parked', resourceKey: b });
      // Nothing was debited from `a` by the refused take.
      expect((await ask([claim(a, 2)])).outcome).toBe('granted');
    });

    test('a take the key cannot have now is booked for when the deficit has refilled', async () => {
      const k = limiter.key('contract::due');
      await limiter.policy(k, { capacity: 3, refillAmount: 1, refillPeriodMs: 10_000 });
      const first = await ask([claim(k, 3)]);
      expect(first.outcome).toBe('granted');
      if (first.outcome === 'granted')
        expect(first.notBefore.getTime()).toBeLessThanOrEqual(limiter.now() + 50);
      const before = limiter.now();
      const verdict = await ask([claim(k, 2)]);
      expect(verdict.outcome).toBe('granted');
      if (verdict.outcome !== 'granted') return;
      // Two refills of one token.
      const waitMs = verdict.notBefore.getTime() - before;
      expect(waitMs).toBeGreaterThanOrEqual(19_000);
      expect(waitMs).toBeLessThanOrEqual(21_000);
    });

    test('a take past the horizon is not booked, and says when it would be', async () => {
      const k = limiter.key('contract::horizon');
      await limiter.policy(k, {
        capacity: 1,
        refillAmount: 1,
        refillPeriodMs: 10_000,
        horizonMs: 15_000,
      });
      expect((await ask([claim(k, 1)])).outcome).toBe('granted');
      expect((await ask([claim(k, 1)])).outcome).toBe('granted');
      const before = limiter.now();
      // Its time would be 20 s off, past the 15 s horizon; worth asking again in 5.
      const verdict = await ask([claim(k, 1)]);
      expect(verdict).toMatchObject({ outcome: 'parked', resourceKey: k });
      if (verdict.outcome !== 'parked') return;
      const waitMs = verdict.readyAt.getTime() - before;
      expect(waitMs).toBeGreaterThanOrEqual(4_000);
      expect(waitMs).toBeLessThanOrEqual(6_000);
    });

    test('a replayed reservation grants without debiting again', async () => {
      const k = limiter.key('contract::replay');
      await limiter.policy(k, { capacity: 1, refillAmount: 1, refillPeriodMs: 60_000 });
      expect((await ask([claim(k, 1)], 'frm_replayed')).outcome).toBe('granted');
      expect((await ask([claim(k, 1)], 'frm_replayed')).outcome).toBe('granted');
      expect((await ask([claim(k, 1)])).outcome).toBe('parked');
    });

    test('a cost above capacity is impossible', async () => {
      const k = limiter.key('contract::impossible');
      await limiter.policy(k, { capacity: 1, refillAmount: 1, refillPeriodMs: 60_000 });
      expect(await ask([claim(k, 2)])).toMatchObject({ outcome: 'impossible', resourceKey: k });
    });

    test('a refund gives the whole take back; a settle under the estimate gives back the difference', async () => {
      const k = limiter.key('contract::settle');
      await limiter.policy(k, { capacity: 4, refillAmount: 1, refillPeriodMs: 60_000 });
      const first = await ask([claim(k, 4)]);
      if (first.outcome !== 'granted') throw new Error('expected a grant');
      await limiter.gate.refund(first.reservationId);
      const second = await ask([claim(k, 4)]);
      if (second.outcome !== 'granted') throw new Error('expected a grant');
      await limiter.gate.settle(second.reservationId, [claim(k, 4)], { [k]: 1 });
      expect((await ask([claim(k, 3)])).outcome).toBe('granted');
      expect((await ask([claim(k, 1)])).outcome).toBe('parked');
    });

    test('a report-only claim is admitted until an overage puts the key in debt', async () => {
      const k = limiter.key('contract::debt');
      await limiter.policy(k, { capacity: 2, refillAmount: 1, refillPeriodMs: 60_000 });
      const report = await ask([claim(k, 0)]);
      if (report.outcome !== 'granted') throw new Error('expected a grant');
      await limiter.gate.settle(report.reservationId, [claim(k, 0)], { [k]: 5 });
      expect((await ask([claim(k, 0)])).outcome).toBe('parked');
    });

    test('a concurrency key gives its slot back on release, whatever was used', async () => {
      const k = limiter.key('contract::slots');
      await limiter.policy(k, {
        capacity: 2,
        refillAmount: 0,
        refillPeriodMs: 1_000,
        returnsOnRelease: true,
      });
      const first = await ask([claim(k, 1)]);
      const second = await ask([claim(k, 1)]);
      if (first.outcome !== 'granted' || second.outcome !== 'granted')
        throw new Error('expected two grants');
      expect((await ask([claim(k, 1)])).outcome).toBe('parked');
      await limiter.gate.settle(first.reservationId, [claim(k, 1)], { [k]: 5 });
      expect((await ask([claim(k, 1)])).outcome).toBe('granted');
      expect((await ask([claim(k, 1)])).outcome).toBe('parked');
    });

    test('a lapsed reservation is listed, a renewed one is not, and an expired one gives its take back', async () => {
      const k = limiter.key('contract::lease');
      await limiter.policy(k, { capacity: 1, refillAmount: 1, refillPeriodMs: 3_600_000 });
      const taken = await ask([claim(k, 1)]);
      if (taken.outcome !== 'granted') throw new Error('expected a grant');
      expect(await limiter.gate.listLapsed(10)).toEqual([]);

      await limiter.wait(LEASE_MS + 200);
      expect(await limiter.gate.listLapsed(10)).toEqual([
        { reservationId: taken.reservationId, keys: [k] },
      ]);
      await limiter.gate.renew(taken.reservationId);
      expect(await limiter.gate.listLapsed(10)).toEqual([]);

      await limiter.wait(LEASE_MS + 200);
      await limiter.gate.lapse(taken.reservationId);
      expect(await limiter.gate.listLapsed(10)).toEqual([]);
      const freed = await ask([claim(k, 1)]);
      expect(freed.outcome).toBe('granted');
      if (freed.outcome === 'granted') await limiter.gate.refund(freed.reservationId);

      // The pod was alive after all: its late settle is charged in full.
      await limiter.gate.settle(taken.reservationId, [claim(k, 1)], { [k]: 1 });
      expect((await ask([claim(k, 1)])).outcome).toBe('parked');
    });

    /** How long after now the gate lets a reservation's work go out. */
    const outIn = async (reservationId: string) =>
      (await limiter.gate.paceAt!(reservationId)).getTime() - limiter.now();

    test('a step on time goes out at its time', async () => {
      const k = limiter.key('contract::on-time');
      await limiter.policy(k, { capacity: 5, refillAmount: 1, refillPeriodMs: 1_000 });
      const taken = await ask([claim(k, 1)]);
      if (taken.outcome !== 'granted') throw new Error('expected a grant');
      expect(await outIn(taken.reservationId)).toBeLessThanOrEqual(150);
    });

    test('work woken late together goes out at the rate, not in a burst; asked early, nothing is held for it', async () => {
      const k = limiter.key('contract::bunched');
      await limiter.policy(k, { capacity: 2, refillAmount: 1, refillPeriodMs: 1_000 });
      // Booked now, now, +1 s and +2 s: the policy's burst of two, then its rate.
      const ids: string[] = [];
      for (let i = 0; i < 4; i += 1) {
        const taken = await ask([claim(k, 1)]);
        if (taken.outcome !== 'granted') throw new Error('expected a grant');
        ids.push(taken.reservationId);
      }
      // Every one of them woken late, and all at once: two go, the burst; the
      // others are told a second from now, and neither holds that second.
      await limiter.wait(2_500);
      const out = [];
      for (const id of ids) out.push(await outIn(id));
      expect(out[0]).toBeLessThanOrEqual(150);
      expect(out[1]).toBeLessThanOrEqual(150);
      for (const later of [out[2]!, out[3]!]) {
        expect(later).toBeGreaterThanOrEqual(850);
        expect(later).toBeLessThanOrEqual(1_150);
      }
      // A second on, whichever asks first goes, and is counted from then.
      await limiter.wait(1_000);
      expect(await outIn(ids[3]!)).toBeLessThanOrEqual(150);
      expect(await outIn(ids[2]!)).toBeGreaterThanOrEqual(850);
      // Gone is gone: asked again, it may go.
      expect(await outIn(ids[3]!)).toBeLessThanOrEqual(150);
    });

    test('several asked at once: what may go goes, in the order given, and the rest are told when', async () => {
      const k = limiter.key('contract::bunched-many');
      await limiter.policy(k, { capacity: 2, refillAmount: 1, refillPeriodMs: 1_000 });
      const ids: string[] = [];
      for (let i = 0; i < 4; i += 1) {
        const taken = await ask([claim(k, 1)]);
        if (taken.outcome !== 'granted') throw new Error('expected a grant');
        ids.push(taken.reservationId);
      }
      await limiter.wait(2_500);
      const out = (await limiter.gate.paceAtMany!(ids)).map(
        (at) => at.getTime() - limiter.now(),
      );
      expect(out[0]).toBeLessThanOrEqual(150);
      expect(out[1]).toBeLessThanOrEqual(150);
      expect(out[2]).toBeGreaterThanOrEqual(850);
      expect(out[2]).toBeLessThanOrEqual(1_150);
      // At least as late as the one before it: a store that can tells it the second after.
      expect(out[3]).toBeGreaterThanOrEqual(out[2]! - 150);
      expect(out[3]).toBeLessThanOrEqual(2_150);
    });

    test('a settle under its estimate gives the pace back, as it gives the booking back', async () => {
      const k = limiter.key('contract::out-settle');
      await limiter.policy(k, { capacity: 1, refillAmount: 1, refillPeriodMs: 10_000 });
      const first = await ask([claim(k, 1)]);
      if (first.outcome !== 'granted') throw new Error('expected a grant');
      expect(await outIn(first.reservationId)).toBeLessThanOrEqual(150);
      await limiter.gate.settle(first.reservationId, [claim(k, 1)], { [k]: 0 });
      const second = await ask([claim(k, 1)]);
      if (second.outcome !== 'granted') throw new Error('expected a grant');
      expect(await outIn(second.reservationId)).toBeLessThanOrEqual(150);
    });

    test('a part-period already elapsed still counts after a take', async () => {
      const k = limiter.key('contract::anchor');
      // Capacity 2, so the bucket is never full again: a full one rightly
      // forgets the time it spent full.
      await limiter.policy(k, { capacity: 2, refillAmount: 1, refillPeriodMs: 400 });
      expect((await ask([claim(k, 2)])).outcome).toBe('granted');
      await limiter.wait(500);
      // One period has passed and 100 ms of the next.
      expect((await ask([claim(k, 1)])).outcome).toBe('granted');
      await limiter.wait(340);
      // 440 ms since the refill anchor, though only 340 since the take.
      expect((await ask([claim(k, 1)])).outcome).toBe('granted');
    });
  });
}

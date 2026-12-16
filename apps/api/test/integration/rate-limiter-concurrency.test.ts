import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { RateLimiter } from '../../src/limits/application/rate-limiter.js';
import { LimitSurface } from '../../src/limits/domain/resource-key.js';
import { TakeOutcome } from '../../src/limits/domain/verdict.js';
import { available } from '../../src/limits/domain/gcra.js';
import { governingPolicy } from '../../src/limits/infrastructure/postgres/rate-limit-store.sql.js';
import { ReservationId, TenantId } from '../../src/kernel/index.js';
import { closeTestPool, seedTenant, testDb, testLimiter, truncateAll } from '../support/database.js';

/**
 * The limiter against a real database, because every property worth asserting
 * here is a property of Postgres rather than of our TypeScript.
 *
 * A unit test with a fake would prove the arithmetic and none of the things
 * that actually go wrong: two first-takers racing to create the same bucket,
 * a cycle between overlapping key sets, a CTE evaluated in an order the
 * planner chose.
 */
function limiter(): RateLimiter {
  return testLimiter({ reservationLeaseMs: 60_000 });
}

/** A policy under `owner`: a tenant id, or `platform` (no tenant). */
async function policy(owner: string, pattern: string, capacity: number, refillPerSec = 1) {
  const owned = `${owner}::${pattern}`;
  await testDb().execute(
    sql`INSERT INTO rate_limit_policy (id, tenant_id, pattern, capacity, refill_amount, refill_period_ms)
        VALUES (${`pol_${owned.replace(/[^a-z0-9]/gi, '')}`.slice(0, 60)}, ${owner === 'platform' ? null : owner}, ${owned},
                ${String(capacity)}, ${String(refillPerSec)}, 1000)
        ON CONFLICT (pattern) DO UPDATE SET capacity = EXCLUDED.capacity`,
  );
}

/**
 * What a take could have at once on `resourceKey` now, from its row and its
 * policy, as `GET /v1/policies/resolve` reports it; null without a row. A
 * policy refilling 0 a second never refills, so its level holds still while
 * a test runs.
 */
async function level(resourceKey: string): Promise<number | null> {
  const rows = await testDb().execute<{
    tat: string | null;
    in_use: string;
    now_ms: string;
    capacity: string;
    refill_amount: string;
    refill_period_ms: number;
    returns_on_release: boolean;
  }>(sql`
    SELECT b.tat::text AS tat, b.in_use::text AS in_use, (extract(epoch FROM now()) * 1000)::text AS now_ms,
      rp.capacity::text AS capacity, rp.refill_amount::text AS refill_amount, rp.refill_period_ms, rp.returns_on_release
    FROM rate_limit_bucket b
    CROSS JOIN LATERAL (SELECT rp.* FROM rate_limit_policy rp ${governingPolicy(sql`b.resource_key`)}) AS rp
    WHERE b.resource_key = ${resourceKey}`);
  const row = rows.rows[0];
  if (!row) return null;
  return available(
    Number(row.now_ms),
    { capacity: Number(row.capacity), refillAmount: Number(row.refill_amount), refillPeriodMs: row.refill_period_ms, returnsOnRelease: row.returns_on_release, horizonMs: 0 },
    { tat: row.tat === null ? null : Number(row.tat), inUse: Number(row.in_use) },
  );
}

describe('rate limiter', () => {
  let tenantId: string;
  const key = (unscoped: string) => `${tenantId}::${unscoped}`;

  beforeEach(async () => {
    await truncateAll();
    tenantId = await seedTenant();
  });

  afterAll(async () => {
    await closeTestPool();
  });

  test('a key with no policy is unlimited and creates no bucket row', async () => {
    const verdict = await limiter().take({
      tenantId: TenantId.from(tenantId),
      reservationId: ReservationId.create(),
      surface: LimitSurface.Tool,
      costs: [{ resourceKey: key('tool::read_file::invocation'), cost: 1 }],
    });

    expect(verdict.outcome).toBe(TakeOutcome.Granted);

    const buckets = await testDb().execute<{ count: string }>(
      sql`SELECT count(*)::text AS count FROM rate_limit_bucket`,
    );
    expect(Number(buckets.rows[0]?.count)).toBe(0);
  });

  test('a take with no policed key writes no reservation, and settling or refunding it does nothing', async () => {
    const reservationId = ReservationId.create();
    const verdict = await limiter().take({
      tenantId: TenantId.from(tenantId),
      reservationId,
      surface: LimitSurface.Tool,
      costs: [
        { resourceKey: key('tool::read_file::invocation'), cost: 1 },
        { resourceKey: key('report:only'), cost: 0 },
      ],
    });

    expect(verdict).toMatchObject({ outcome: TakeOutcome.Granted, taken: [], replayed: false });
    expect(await limiter().openKeys(reservationId)).toBeNull();
    await limiter().settle(reservationId, { [key('tool::read_file::invocation')]: 5 });
    await limiter().refund(reservationId);
    const rows = await testDb().execute<{ count: string }>(sql`SELECT count(*)::text AS count FROM rate_limit_reservation`);
    expect(Number(rows.rows[0]?.count)).toBe(0);
  });

  test('a reservation holds only the policed keys', async () => {
    await policy(tenantId, 'llm::*::*::api-call', 10, 0);
    const reservationId = ReservationId.create();
    const verdict = await limiter().take({
      tenantId: TenantId.from(tenantId),
      reservationId,
      surface: LimitSurface.Llm,
      costs: [
        { resourceKey: key('llm::a::b::api-call'), cost: 1 },
        { resourceKey: key('tool::unpoliced'), cost: 3 },
      ],
    });

    expect(verdict).toMatchObject({ outcome: TakeOutcome.Granted, taken: [{ resourceKey: key('llm::a::b::api-call'), cost: 1 }] });
    expect(await limiter().openKeys(reservationId)).toEqual([key('llm::a::b::api-call')]);
  });

  test('exactly capacity/cost takes succeed and no bucket goes below zero', async () => {
    await policy(tenantId, 'llm::*::*::api-call', 10, 0);

    const attempts = await Promise.all(
      Array.from({ length: 25 }, () =>
        limiter().take({
          tenantId: TenantId.from(tenantId),
          reservationId: ReservationId.create(),
          surface: LimitSurface.Llm,
          costs: [{ resourceKey: key('llm::anthropic::sonnet::api-call'), cost: 1 }],
        }),
      ),
    );

    const granted = attempts.filter((v) => v.outcome === TakeOutcome.Granted);
    expect(granted).toHaveLength(10);
    expect(await level(key('llm::anthropic::sonnet::api-call'))).toBeCloseTo(0, 3);
  });

  test('a replayed reservation id debits once', async () => {
    await policy(tenantId, '*', 100, 0);
    const reservationId = ReservationId.create();

    const first = await limiter().take({
      tenantId: TenantId.from(tenantId),
      reservationId,
      surface: LimitSurface.Llm,
      costs: [{ resourceKey: key('llm::anthropic::sonnet::api-call'), cost: 30 }],
    });
    const second = await limiter().take({
      tenantId: TenantId.from(tenantId),
      reservationId,
      surface: LimitSurface.Llm,
      costs: [{ resourceKey: key('llm::anthropic::sonnet::api-call'), cost: 30 }],
    });

    expect(first.outcome).toBe(TakeOutcome.Granted);
    expect(second.outcome).toBe(TakeOutcome.Granted);
    expect(second.outcome === TakeOutcome.Granted && second.replayed).toBe(true);
    // 70, not 40: the second take found its reservation already there.
    expect(await level(key('llm::anthropic::sonnet::api-call'))).toBeCloseTo(70, 3);
  });

  test('a refusal on one key leaves the others untouched', async () => {
    await policy(tenantId, 'llm::*::*::api-call', 100, 0);
    await policy(tenantId, 'llm::*::*::output-tokens', 5, 0);

    const verdict = await limiter().take({
      tenantId: TenantId.from(tenantId),
      reservationId: ReservationId.create(),
      surface: LimitSurface.Llm,
      costs: [
        { resourceKey: key('llm::anthropic::sonnet::api-call'), cost: 1 },
        { resourceKey: key('llm::anthropic::sonnet::output-tokens'), cost: 50 },
      ],
    });

    // 50 > capacity 5, so this is impossible rather than merely throttled —
    // nothing about waiting makes it truer.
    expect(verdict.outcome).toBe(TakeOutcome.Impossible);

    // The whole point of gating `debited` on the verdict: api-call was never
    // debited-and-refunded, it was never debited.
    const buckets = await testDb().execute<{ count: string }>(
      sql`SELECT count(*)::text AS count FROM rate_limit_bucket`,
    );
    expect(Number(buckets.rows[0]?.count)).toBe(0);
  });

  test('overlapping key sets taken in opposite orders do not deadlock', async () => {
    await policy(tenantId, '*', 1000, 0);
    const a = key('aaa:one');
    const b = key('zzz:two');

    // Both takes name the same two keys in opposite orders. Without sorting
    // inside the statement this is the textbook two-lock cycle.
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        limiter().take({
          tenantId: TenantId.from(tenantId),
          reservationId: ReservationId.create(),
          surface: LimitSurface.Tool,
          costs:
            index % 2 === 0
              ? [
                  { resourceKey: a, cost: 1 },
                  { resourceKey: b, cost: 1 },
                ]
              : [
                  { resourceKey: b, cost: 1 },
                  { resourceKey: a, cost: 1 },
                ],
        }),
      ),
    );

    expect(results.every((v) => v.outcome === TakeOutcome.Granted)).toBe(true);
  });

  test('a settle under the estimate gives the difference back', async () => {
    await policy(tenantId, '*', 1000, 0);
    const reservationId = ReservationId.create();

    await limiter().take({
      tenantId: TenantId.from(tenantId),
      reservationId,
      surface: LimitSurface.Llm,
      costs: [{ resourceKey: key('llm::anthropic::sonnet::output-tokens'), cost: 800 }],
    });

    // Reserved the ceiling, used a fraction of it — the ordinary case.
    await limiter().settle(reservationId, {
      [key('llm::anthropic::sonnet::output-tokens')]: 120,
    });

    expect(await level(key('llm::anthropic::sonnet::output-tokens'))).toBeCloseTo(1000 - 120, 3);
  });

  test('settle never refuses, and may take a bucket negative', async () => {
    await policy(tenantId, '*', 100, 0);
    const reservationId = ReservationId.create();

    await limiter().take({
      tenantId: TenantId.from(tenantId),
      reservationId,
      surface: LimitSurface.Llm,
      costs: [{ resourceKey: key('llm::anthropic::sonnet::output-tokens'), cost: 10 }],
    });

    // The provider reported far more than was reserved. The tokens are spent;
    // refusing to record that would be an accounting lie.
    await limiter().settle(reservationId, {
      [key('llm::anthropic::sonnet::output-tokens')]: 500,
    });

    expect(await level(key('llm::anthropic::sonnet::output-tokens'))).toBeCloseTo(100 - 500, 3);
  });

  test('a refund returns everything and closes the reservation', async () => {
    await policy(tenantId, '*', 100, 0);
    const reservationId = ReservationId.create();

    await limiter().take({
      tenantId: TenantId.from(tenantId),
      reservationId,
      surface: LimitSurface.Tool,
      costs: [{ resourceKey: key('tool::write_file::invocation'), cost: 40 }],
    });
    await limiter().refund(reservationId);

    expect(await level(key('tool::write_file::invocation'))).toBeCloseTo(100, 3);
    expect(await limiter().openReservations()).toBe(0);
  });

  test('a take the key cannot have now is booked for when it can, and refill clamps at capacity', async () => {
    await policy(tenantId, '*', 100, 10);
    const take = (cost: number) =>
      limiter().take({
        tenantId: TenantId.from(tenantId),
        reservationId: ReservationId.create(),
        surface: LimitSurface.Llm,
        costs: [{ resourceKey: key('llm::a::b::api-call'), cost }],
      });

    expect(await take(100)).toMatchObject({ outcome: TakeOutcome.Granted, waitMs: 0 });
    // Empty: 50 more at 10 a second is five seconds off.
    const later = await take(50);
    if (later.outcome !== TakeOutcome.Granted) throw new Error(`expected a booking, got ${later.outcome}`);
    expect(later.waitMs).toBeGreaterThan(4_900);
    expect(later.waitMs).toBeLessThanOrEqual(5_000);

    // Move the clock on, by moving the key's time back: long enough idle, it is full and no fuller.
    await testDb().execute(sql`UPDATE rate_limit_bucket SET tat = tat - 60000`);
    expect(await level(key('llm::a::b::api-call'))).toBe(100);
  });

  test("a queue's in-flight key is bounded by its queue policy alone: a catch-all leaves it unbounded", async () => {
    await policy(tenantId, '*', 1, 0);
    // `maxConcurrency: 2` on every tenant's `billing` queue, as the deployment config writes it.
    await testDb().execute(sql`
      INSERT INTO rate_limit_policy (id, tenant_id, pattern, capacity, refill_amount, refill_period_ms, returns_on_release)
      VALUES ('pol_queue_billing', NULL, 'defaults::tool-queue::billing::in-flight', '2', '0', 1000, true)
    `);
    const take = (key: string) =>
      limiter().take({ tenantId: TenantId.from(tenantId), reservationId: ReservationId.create(), surface: LimitSurface.Tool, costs: [{ resourceKey: key, cost: 1 }] });

    // No queue policy for `email`: unpoliced, however many, though `*` allows one.
    for (let i = 0; i < 5; i += 1) expect(await take(key('tool-queue::email::in-flight'))).toMatchObject({ outcome: TakeOutcome.Granted, taken: [] });

    const billing = key('tool-queue::billing::in-flight');
    const first = await take(billing);
    expect((await take(billing)).outcome).toBe(TakeOutcome.Granted);
    expect((await take(billing)).outcome).toBe(TakeOutcome.Throttled);
    // A call answered gives its slot back.
    if (first.outcome !== TakeOutcome.Granted) throw new Error('expected a grant');
    await limiter().settle(first.reservationId, { [billing]: 1 });
    expect((await take(billing)).outcome).toBe(TakeOutcome.Granted);
  });

  test('the most specific policy wins, and an underscore is not a wildcard', async () => {
    await policy(tenantId, '*', 1, 0);
    await policy(tenantId, 'customer:acme_1', 100, 0);

    // Hits the specific policy: capacity 100.
    const specific = await limiter().take({
      tenantId: TenantId.from(tenantId),
      reservationId: ReservationId.create(),
      surface: LimitSurface.Tool,
      costs: [{ resourceKey: key('customer:acme_1'), cost: 50 }],
    });
    expect(specific.outcome).toBe(TakeOutcome.Granted);

    // `acme_1` must NOT match `acmeX1`. If the underscore were treated as
    // LIKE's single-character wildcard this would draw on the wrong bucket.
    const neighbour = await limiter().take({
      tenantId: TenantId.from(tenantId),
      reservationId: ReservationId.create(),
      surface: LimitSurface.Tool,
      costs: [{ resourceKey: key('customer:acmeX1'), cost: 50 }],
    });
    // Falls through to `*`, capacity 1, so 50 is impossible.
    expect(neighbour.outcome).toBe(TakeOutcome.Impossible);
  });

  describe('settling usage', () => {
    const tokens = async () => Number(await level(key('llm::a::b::output-tokens')));
    // The work started that long ago: what the key refilled since is what a settle forgives.
    const backdate = (reservationId: ReservationId, ms: number) =>
      testDb().execute(
        sql`UPDATE rate_limit_reservation
            SET taken_at = taken_at - (${String(ms)} || ' milliseconds')::interval,
                not_before = not_before - (${String(ms)} || ' milliseconds')::interval
            WHERE id = ${reservationId.value}`,
      );
    const recorded = async (reservationId: ReservationId) => {
      const rows = await testDb().execute<{ used: Record<string, number>; charged: Record<string, number> }>(
        sql`SELECT used, charged FROM rate_limit_reservation WHERE id = ${reservationId.value}`,
      );
      return rows.rows[0];
    };
    const take = (reservationId: ReservationId, cost: number) =>
      limiter().take({
        tenantId: TenantId.from(tenantId),
        reservationId,
        surface: LimitSurface.Llm,
        costs: [{ resourceKey: key('llm::a::b::output-tokens'), cost }],
      });

    test('overage reported soon after the take is charged less the refill since', async () => {
      // 600 a minute: refills 10 a second.
      await policy(tenantId, 'llm::*::*::output-tokens', 600, 10);
      const reservationId = ReservationId.create();
      await take(reservationId, 10);
      await backdate(reservationId, 2_000);

      await limiter().settle(reservationId, { [key('llm::a::b::output-tokens')]: 60 });

      // Overage 50, less 2s x 10/s = 30 charged on top of the 10 reserved.
      // Close rather than equal: the real milliseconds between take and
      // settle refill a little more.
      expect(await tokens()).toBeCloseTo(600 - 10 - 30, -1);
      const { used, charged } = (await recorded(reservationId)) ?? {};
      expect(used).toEqual({ [key('llm::a::b::output-tokens')]: 60 });
      expect(charged?.[key('llm::a::b::output-tokens')]).toBeCloseTo(40, 0);
    });

    test('overage from a call that outlived the window is recorded but not charged', async () => {
      await policy(tenantId, 'llm::*::*::output-tokens', 600, 10);
      const reservationId = ReservationId.create();
      await take(reservationId, 10);
      await backdate(reservationId, 5 * 60_000);

      await limiter().settle(reservationId, { [key('llm::a::b::output-tokens')]: 500 });

      expect(await tokens()).toBeCloseTo(600 - 10, -1);
      expect((await recorded(reservationId))?.used).toEqual({ [key('llm::a::b::output-tokens')]: 500 });
      expect((await recorded(reservationId))?.charged).toEqual({ [key('llm::a::b::output-tokens')]: 10 });
    });

    test('a settle after the lease expired charges its usage with decay instead of dropping it', async () => {
      await policy(tenantId, 'llm::*::*::output-tokens', 600, 10);
      const reservationId = ReservationId.create();
      await take(reservationId, 10);
      await limiter().refund(reservationId, true);
      expect(await tokens()).toBeCloseTo(600, -1);
      await backdate(reservationId, 2_000);

      await limiter().settle(reservationId, { [key('llm::a::b::output-tokens')]: 60 });

      // Nothing was reserved any more: all 60 is overage, less 20 refilled.
      expect(await tokens()).toBeCloseTo(600 - 40, -1);
    });

    test('a report-only claim is admitted until its bucket is in debt', async () => {
      await policy(tenantId, 'ny:*', 100, 0);
      const report = (reservationId: ReservationId) =>
        limiter().take({
          tenantId: TenantId.from(tenantId),
          reservationId,
          surface: LimitSurface.Tool,
          costs: [{ resourceKey: key('ny:requests'), cost: 0 }],
        });

      const first = ReservationId.create();
      expect((await report(first)).outcome).toBe(TakeOutcome.Granted);
      await limiter().settle(first, { [key('ny:requests')]: 150 });

      expect((await report(ReservationId.create())).outcome).toBe(TakeOutcome.Throttled);
    });
  });

  test('two tenants charging a platform key draw on one bucket', async () => {
    const other = await seedTenant('ten_other000000000000000');
    await policy('platform', 'llm::anthropic::*::api-call', 3, 0);
    const shared = 'platform::llm::anthropic::sonnet::api-call';

    const takes = await Promise.all(
      [tenantId, other, tenantId, other].map((owner) =>
        limiter().take({
          tenantId: TenantId.from(owner),
          reservationId: ReservationId.create(),
          surface: LimitSurface.Llm,
          costs: [{ resourceKey: shared, cost: 1 }],
        }),
      ),
    );

    expect(takes.filter((v) => v.outcome === TakeOutcome.Granted)).toHaveLength(3);
    const buckets = await testDb().execute<{ resource_key: string }>(sql`SELECT resource_key FROM rate_limit_bucket`);
    expect(buckets.rows).toEqual([{ resource_key: shared }]);
    expect(await level(shared)).toBeCloseTo(0, 3);
  });

  test("one tenant's policy never applies to another tenant's keys", async () => {
    const other = await seedTenant('ten_other000000000000000');
    await policy(tenantId, '*', 1, 0);

    // Same key under the other tenant: no policy there, so unlimited.
    const verdict = await limiter().take({
      tenantId: TenantId.from(other),
      reservationId: ReservationId.create(),
      surface: LimitSurface.Tool,
      costs: [{ resourceKey: `${other}::customer:acme`, cost: 50 }],
    });
    expect(verdict.outcome).toBe(TakeOutcome.Granted);
  });

  test('a pattern without a literal owner, or under an owner that is not its tenant, is refused', async () => {
    const insert = async (owner: string | null, pattern: string) =>
      await testDb().execute(
        sql`INSERT INTO rate_limit_policy (id, tenant_id, pattern, capacity, refill_amount, refill_period_ms)
            VALUES (${`pol_${crypto.randomUUID().slice(0, 8)}`}, ${owner}, ${pattern}, 1, 1, 1000)`,
      );
    const other = await seedTenant('ten_other000000000000000');

    await expect(insert(tenantId, 'llm::*::*::api-call')).rejects.toThrow();
    await expect(insert(null, '*::llm::*::*::api-call')).rejects.toThrow();
    await expect(insert(tenantId, `${other}::*`)).rejects.toThrow();
  });

  test('a take part-way into a period is booked for the next unit, not a whole period from now', async () => {
    await policy(tenantId, 'tool::add::invocation', 1, 1);
    const take = () =>
      limiter().take({
        tenantId: TenantId.from(tenantId),
        reservationId: ReservationId.create(),
        surface: LimitSurface.Tool,
        costs: [{ resourceKey: key('tool::add::invocation'), cost: 1 }],
      });
    expect((await take()).outcome).toBe(TakeOutcome.Granted);
    await new Promise((resolve) => setTimeout(resolve, 400));

    const booked = await take();
    if (booked.outcome !== TakeOutcome.Granted) throw new Error(`expected a booking, got ${booked.outcome}`);
    // The next unit is due a second after the first take, so about 600ms off.
    expect(booked.waitMs).toBeGreaterThan(300);
    expect(booked.waitMs).toBeLessThan(700);
  });

  test('a settle says which keys it gave capacity back on, and a second settle gives back nothing', async () => {
    await policy(tenantId, 'tool::add::invocation', 10, 1);
    await testDb().execute(sql`
      INSERT INTO rate_limit_policy (id, tenant_id, pattern, capacity, refill_amount, refill_period_ms, returns_on_release)
      VALUES ('pol_slots', ${tenantId}, ${`${tenantId}::slots`}, 2, 0, 1000, true)
    `);
    const add = key('tool::add::invocation');
    const slots = key('slots');
    const take = async (costs: Record<string, number>) => {
      const reservationId = ReservationId.create();
      const verdict = await limiter().take({
        tenantId: TenantId.from(tenantId),
        reservationId,
        surface: LimitSurface.Tool,
        costs: Object.entries(costs).map(([resourceKey, cost]) => ({ resourceKey, cost })),
      });
      expect(verdict.outcome).toBe(TakeOutcome.Granted);
      return reservationId;
    };

    // Used what it reserved on a rate key: nothing comes back.
    const atEstimate = await take({ [add]: 1 });
    expect(await limiter().settle(atEstimate, { [add]: 1 })).toEqual([]);
    // Used less: the rest comes back on that key.
    const under = await take({ [add]: 3 });
    expect(await limiter().settle(under, { [add]: 1 })).toEqual([add]);
    // A concurrency slot comes back whatever was used.
    const slot = await take({ [slots]: 1, [add]: 1 });
    expect(await limiter().settle(slot, { [slots]: 1, [add]: 1 })).toEqual([slots]);
    expect(await limiter().settle(slot, { [slots]: 1, [add]: 1 })).toEqual([]);
  });

  test('takes, settles and refunds work the same with the flush waited for or not', async () => {
    await policy(tenantId, 'tool::add::invocation', 5, 0);
    const add = key('tool::add::invocation');
    for (const sync of [true, false]) {
      const limits = testLimiter({ reservationLeaseMs: 60_000, rateLimitSyncCommit: sync });
      const input = () => ({ tenantId: TenantId.from(tenantId), reservationId: ReservationId.create(), surface: LimitSurface.Tool, costs: [{ resourceKey: add, cost: 1 }] });
      const taken = input();
      expect((await limits.take(taken)).outcome).toBe(TakeOutcome.Granted);
      expect(await limits.settle(taken.reservationId, { [add]: 1 })).toEqual([]);
      const refunded = input();
      expect((await limits.takeUnlessQueued(refunded, [add])).outcome).toBe(TakeOutcome.Granted);
      await limits.refund(refunded.reservationId);
      const batch = await limits.takeMany([input(), input()], add);
      expect(batch.map((verdict) => verdict.outcome)).toEqual(sync ? [TakeOutcome.Granted, TakeOutcome.Granted] : [TakeOutcome.Granted, TakeOutcome.Throttled]);
    }
    // 5, less a settled take and a batch per round, the refunds given back; the last batch got one of two.
    expect(await level(add)).toBeCloseTo(0, 3);
  });

  test('a first take joins the queue when someone waits on one of its keys, and takes nothing', async () => {
    await policy(tenantId, 'tool::add::invocation', 10, 0);
    const add = key('tool::add::invocation');
    const input = () => ({ tenantId: TenantId.from(tenantId), reservationId: ReservationId.create(), surface: LimitSurface.Tool, costs: [{ resourceKey: add, cost: 1 }] });

    expect((await limiter().takeUnlessQueued(input(), [add])).outcome).toBe(TakeOutcome.Granted);

    // Someone parked on the key.
    await testDb().execute(sql`
      INSERT INTO run (id, tenant_id, process_kind, process_name, status, root_run_id, definition_hash) VALUES ('run_w', ${tenantId}, 'workflow', 'flow', 'waiting', 'run_w', 'none')
    `);
    await testDb().execute(sql`
      INSERT INTO interrupt (id, run_id, root_run_id, tenant_id, kind, status, key, payload)
      VALUES ('int_w', 'run_w', 'run_w', ${tenantId}, 'resource', 'open', 'resource:k#1', ${JSON.stringify({ resourceKey: add })}::jsonb)
    `);
    const before = await level(add);
    expect(await limiter().takeUnlessQueued(input(), [add])).toEqual({ outcome: TakeOutcome.Queued, resourceKey: add });
    expect(await level(add)).toBeCloseTo(before!, 6);
    // The drain, taking for the waiter, is not turned away.
    expect((await limiter().take(input())).outcome).toBe(TakeOutcome.Granted);
  });

  test('takes booked together spend the sum at one time, with a reservation each; a replay or a sum too big goes apart', async () => {
    await policy(tenantId, 'tool::add::invocation', 5, 0);
    const add = key('tool::add::invocation');
    const input = (cost = 1) => ({ tenantId: TenantId.from(tenantId), reservationId: ReservationId.create(), surface: LimitSurface.Tool, costs: [{ resourceKey: add, cost }] });

    const three = [input(), input(), input()];
    expect(await limiter().takeTogether(three, [add])).toEqual({ waitMs: 0 });
    expect(await level(add)).toBeCloseTo(2, 3);
    const rows = await testDb().execute<{ id: string; taken: Record<string, number>; same: boolean }>(
      sql`SELECT id, taken, (SELECT count(DISTINCT not_before) FROM rate_limit_reservation) = 1 AS same FROM rate_limit_reservation ORDER BY id`,
    );
    expect(rows.rows.map((row) => row.id).sort()).toEqual(three.map((entry) => entry.reservationId.value).sort());
    expect(rows.rows.every((row) => row.taken[add] === 1 && row.same)).toBe(true);

    // One of them already taken: a replay, so they go apart and nothing more is spent.
    expect(await limiter().takeTogether([three[0]!, input()], [add])).toBeNull();
    // Three more would fit apart only in part: 3 > the 2 left is past the key for now, and 6 > capacity is too big.
    expect(await limiter().takeTogether([input(3), input(3)], [add])).toBeNull();
    expect(await level(add)).toBeCloseTo(2, 3);
    // Each settles on its own reservation.
    expect(await limiter().settle(three[0]!.reservationId, { [add]: 0 })).toEqual([add]);
    expect(await level(add)).toBeCloseTo(3, 3);
  });

  describe('many takes in one statement', () => {
    const request = (costs: Record<string, number>, reservationId = ReservationId.create()) => ({
      tenantId: TenantId.from(tenantId),
      reservationId,
      surface: LimitSurface.Tool,
      costs: Object.entries(costs).map(([resourceKey, cost]) => ({ resourceKey, cost })),
    });

    test('grants in order until the stop key runs short, and tries nothing after', async () => {
      await policy(tenantId, 'tool::add::invocation', 3, 0);
      const add = key('tool::add::invocation');
      const verdicts = await limiter().takeMany([1, 2, 3, 4, 5].map(() => request({ [add]: 1 })), add);

      expect(verdicts.map((verdict) => verdict.outcome)).toEqual([TakeOutcome.Granted, TakeOutcome.Granted, TakeOutcome.Granted, TakeOutcome.Throttled]);
      expect(await level(add)).toBeCloseTo(0, 3);
      const reservations = await testDb().execute<{ count: number }>(sql`SELECT count(*)::int AS count FROM rate_limit_reservation`);
      expect(reservations.rows[0]?.count).toBe(3);
    });

    test('one refused by another key is answered and the rest still go', async () => {
      await policy(tenantId, 'tool::add::invocation', 10, 0);
      await policy(tenantId, 'customer:*', 1, 0);
      const add = key('tool::add::invocation');
      const verdicts = await limiter().takeMany(
        [
          request({ [add]: 1, [key('customer:acme')]: 1 }),
          request({ [add]: 1, [key('customer:acme')]: 1 }),
          request({ [add]: 1, [key('customer:globex')]: 1 }),
          request({ [add]: 1, [key('customer:huge')]: 5 }),
        ],
        add,
      );

      expect(verdicts).toMatchObject([
        { outcome: TakeOutcome.Granted },
        { outcome: TakeOutcome.Throttled, resourceKey: key('customer:acme') },
        { outcome: TakeOutcome.Granted },
        { outcome: TakeOutcome.Impossible, resourceKey: key('customer:huge') },
      ]);
    });

    test('a reservation already taken is a replay, and takes nothing again', async () => {
      await policy(tenantId, 'tool::add::invocation', 2, 0);
      const add = key('tool::add::invocation');
      const first = request({ [add]: 1 });
      await limiter().take(first);

      const verdicts = await limiter().takeMany([first, request({ [add]: 1 }), request({ [add]: 1 })], add);
      expect(verdicts.map((verdict) => verdict.outcome)).toEqual([TakeOutcome.Granted, TakeOutcome.Granted, TakeOutcome.Throttled]);
      expect(verdicts[0]).toMatchObject({ replayed: true });
    });

    test('batches and single takes on overlapping keys, all at once, neither deadlock nor overdraw', async () => {
      await policy(tenantId, 'tool::add::invocation', 40, 0);
      await policy(tenantId, 'customer:*', 1_000, 0);
      const add = key('tool::add::invocation');
      // Keys in different orders from either side, which is what would cycle if the batch locked as it went.
      const costs = (i: number) => ({ [key(`customer:${i % 3}`)]: 1, [add]: 1 });
      const work = await Promise.all([
        ...[0, 1, 2, 3].map((batch) => limiter().takeMany([0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((i) => request(costs(batch * 10 + i))), add)),
        ...Array.from({ length: 20 }, (_, i) => limiter().take(request(costs(i)))),
      ]);
      const granted = work.flat().filter((verdict) => verdict.outcome === TakeOutcome.Granted).length;
      expect(granted).toBe(40);
      expect(await level(add)).toBeCloseTo(0, 3);
    });
  });
});

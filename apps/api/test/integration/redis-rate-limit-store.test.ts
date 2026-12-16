import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { PgUnitOfWork } from '../../src/database/unit-of-work.js';
import { MemoryEventBus } from '../../src/event-bus/infrastructure/memory/memory-event-bus.js';
import { ReservationId, TenantId } from '../../src/kernel/index.js';
import { PolicyCache } from '../../src/limits/application/policy-cache.js';
import { RateLimiter } from '../../src/limits/application/rate-limiter.js';
import { LimitSurface } from '../../src/limits/domain/resource-key.js';
import { TakeOutcome } from '../../src/limits/domain/verdict.js';
import { PostgresPolicyStore } from '../../src/limits/infrastructure/postgres/postgres-policy-store.js';
import { RedisRateLimitStore } from '../../src/limits/infrastructure/redis/redis-rate-limit-store.js';
import { redisKeys } from '../../src/redis-keys.js';
import { closeTestPool, seedTenant, testDb, truncateAll } from '../support/database.js';
import { closeTestRedis, flushTestRedis, testKeys, testRedis } from '../support/redis.js';

const PREFIX = 'test';

/**
 * The Redis store under the races `rate-limiter-concurrency.test.ts` puts
 * the SQL through. A script runs alone, so these are about the scripts'
 * arithmetic holding across many callers, not about locks.
 */
describe('redis rate limiter', () => {
  let tenantId: string;
  let bus: MemoryEventBus;
  let repository: PostgresPolicyStore;
  let cache: PolicyCache;
  let limiter: RateLimiter;
  const key = (unscoped: string) => `${tenantId}::${unscoped}`;
  const input = (costs: Record<string, number>, reservationId = ReservationId.create()) => ({
    tenantId: TenantId.from(tenantId),
    reservationId,
    surface: LimitSurface.Tool,
    costs: Object.entries(costs).map(([resourceKey, cost]) => ({ resourceKey, cost })),
  });
  /** A unit every 23 days or so, so a level holds still while a test runs. */
  const PERIOD_MS = 2_000_000_000;
  const policy = async (pattern: string, capacity: number) => {
    await repository.put({
      pattern: key(pattern),
      capacity,
      refillAmount: 1,
      refillPeriodMs: PERIOD_MS,
    });
    await cache.changed([tenantId]);
  };
  const level = (resourceKey: string, capacity: number) =>
    limiter.available(resourceKey, {
      capacity,
      refillAmount: 1,
      refillPeriodMs: PERIOD_MS,
      returnsOnRelease: false,
      horizonMs: 0,
    });

  beforeEach(async () => {
    await truncateAll();
    tenantId = await seedTenant();
    await flushTestRedis();
    bus = new MemoryEventBus();
    await bus.start();
    repository = new PostgresPolicyStore(new PgUnitOfWork(testDb() as never));
    cache = new PolicyCache(repository, bus, bus);
    limiter = new RateLimiter(
      new RedisRateLimitStore(testRedis(), cache, {
        leaseMs: 60_000,
        prefix: PREFIX,
      }),
    );
  });

  afterAll(async () => {
    await closeTestRedis();
    await closeTestPool();
  });

  test('exactly capacity/cost takes succeed among many at once', async () => {
    await policy('tool::add', 10);
    const verdicts = await Promise.all(
      Array.from({ length: 25 }, () => limiter.take(input({ [key('tool::add')]: 1 }))),
    );
    expect(verdicts.filter((verdict) => verdict.outcome === TakeOutcome.Granted)).toHaveLength(10);
    expect(await level(key('tool::add'), 10)).toBeCloseTo(0, 3);
  });

  test('a replayed reservation id debits once, however many ask at once', async () => {
    await policy('tool::add', 100);
    const id = ReservationId.create();
    const verdicts = await Promise.all(
      Array.from({ length: 5 }, () => limiter.take(input({ [key('tool::add')]: 30 }, id))),
    );
    expect(verdicts.every((verdict) => verdict.outcome === TakeOutcome.Granted)).toBe(true);
    expect(
      verdicts.filter((verdict) => verdict.outcome === TakeOutcome.Granted && verdict.replayed),
    ).toHaveLength(4);
    expect(await level(key('tool::add'), 100)).toBeCloseTo(70, 3);
  });

  test('a key with no policy is unlimited and leaves nothing behind', async () => {
    const verdict = await limiter.take(input({ [key('free')]: 1_000 }));
    expect(verdict).toMatchObject({ outcome: TakeOutcome.Granted, taken: [] });
    expect(await testKeys(`${PREFIX}:*`)).toEqual([]);
  });

  test('a settle says which keys it gave back on, once, however many settle at once', async () => {
    await policy('tool::add', 5);
    const taken = input({ [key('tool::add')]: 3 });
    await limiter.take(taken);
    const settles = await Promise.all(
      Array.from({ length: 4 }, () =>
        limiter.settle(taken.reservationId, { [key('tool::add')]: 1 }),
      ),
    );
    expect(settles.filter((keys) => keys?.length === 1)).toHaveLength(1);
    expect(await level(key('tool::add'), 5)).toBeCloseTo(4, 3);
    expect(await limiter.openReservations()).toBe(0);
  });

  test('a first take joins the queue when someone waits on one of its keys, and takes nothing', async () => {
    await policy('tool::add', 10);
    const add = key('tool::add');
    expect((await limiter.takeUnlessQueued(input({ [add]: 1 }), [add])).outcome).toBe(
      TakeOutcome.Granted,
    );
    // As the fair queue counts a step parked on the key.
    await testRedis().set(redisKeys(PREFIX).rq('count', add), '1');
    expect(await limiter.takeUnlessQueued(input({ [add]: 1 }), [add])).toEqual({
      outcome: TakeOutcome.Queued,
      resourceKey: add,
    });
    expect(await level(add, 10)).toBeCloseTo(9, 3);
    // The drain, taking for the waiter, is not turned away.
    expect((await limiter.take(input({ [add]: 1 }))).outcome).toBe(TakeOutcome.Granted);
  });

  test('takes booked together spend the sum at one time, a reservation each; a replay or a sum too big goes apart', async () => {
    await policy('tool::add', 5);
    const add = key('tool::add');
    const three = [input({ [add]: 1 }), input({ [add]: 1 }), input({ [add]: 1 })];
    expect(await limiter.takeTogether(three, [add])).toEqual({ waitMs: 0 });
    expect(await level(add, 5)).toBeCloseTo(2, 3);
    expect(await limiter.openReservations()).toBe(3);

    expect(await limiter.takeTogether([three[0]!, input({ [add]: 1 })], [add])).toBeNull();
    expect(
      await limiter.takeTogether([input({ [add]: 3 }), input({ [add]: 3 })], [add]),
    ).toBeNull();
    expect(await level(add, 5)).toBeCloseTo(2, 3);
    expect(await limiter.settle(three[0]!.reservationId, { [add]: 0 })).toEqual([add]);
    expect(await level(add, 5)).toBeCloseTo(3, 3);
  });

  describe('many takes in one script', () => {
    test('grants in order until the stop key runs short, and tries nothing after', async () => {
      await policy('tool::add', 3);
      const add = key('tool::add');
      const verdicts = await limiter.takeMany(
        [1, 2, 3, 4, 5].map(() => input({ [add]: 1 })),
        add,
      );
      expect(verdicts.map((verdict) => verdict.outcome)).toEqual([
        TakeOutcome.Granted,
        TakeOutcome.Granted,
        TakeOutcome.Granted,
        TakeOutcome.Throttled,
      ]);
      expect(await limiter.openReservations()).toBe(3);
    });

    test('one refused by another key is answered and the rest still go', async () => {
      await policy('tool::add', 10);
      await policy('customer:*', 1);
      const add = key('tool::add');
      const verdicts = await limiter.takeMany(
        [
          input({ [add]: 1, [key('customer:acme')]: 1 }),
          input({ [add]: 1, [key('customer:acme')]: 1 }),
          input({ [add]: 1, [key('customer:globex')]: 1 }),
          input({ [add]: 1, [key('customer:huge')]: 5 }),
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

    test('batches and single takes on overlapping keys, all at once, never overdraw', async () => {
      await policy('tool::add', 40);
      await policy('customer:*', 1_000);
      const add = key('tool::add');
      const costs = (i: number) => ({ [key(`customer:${i % 3}`)]: 1, [add]: 1 });
      const work = await Promise.all([
        ...[0, 1, 2, 3].map((batch) =>
          limiter.takeMany(
            [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((i) => input(costs(batch * 10 + i))),
            add,
          ),
        ),
        ...Array.from({ length: 20 }, (_, i) => limiter.take(input(costs(i)))),
      ]);
      expect(work.flat().filter((verdict) => verdict.outcome === TakeOutcome.Granted)).toHaveLength(
        40,
      );
      expect(await level(add, 40)).toBeCloseTo(0, 3);
    });
  });

  test('a policy written and signalled reaches the next take', async () => {
    const add = key('tool::add');
    await policy('tool::add', 1);
    expect((await limiter.take(input({ [add]: 1 }))).outcome).toBe(TakeOutcome.Granted);
    expect((await limiter.take(input({ [add]: 1 }))).outcome).toBe(TakeOutcome.Throttled);
    await policy('tool::add', 3);
    expect((await limiter.take(input({ [add]: 1 }))).outcome).toBe(TakeOutcome.Granted);
  });

  test('a reservation keeps the policy it was taken under, so a settle moves the key as the take did', async () => {
    const add = key('tool::add');
    await policy('tool::add', 4);
    const taken = input({ [add]: 4 });
    await limiter.take(taken);
    await testDb().execute(sql`DELETE FROM rate_limit_policy`);
    await repository.replace(tenantId, []);
    await cache.changed([tenantId]);
    await limiter.refund(taken.reservationId);
    await policy('tool::add', 4);
    expect(await level(add, 4)).toBeCloseTo(4, 3);
  });
});

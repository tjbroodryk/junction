import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { PgUnitOfWork } from '../../src/database/unit-of-work.js';
import { MemoryEventBus } from '../../src/event-bus/infrastructure/memory/memory-event-bus.js';
import { harnessStore } from '../support/stores.js';
import {
  PARK_GRACE_MS,
  RECONCILE_BACKSTOP_MS,
  RedisResourceQueueStore,
} from '../../src/harness/infrastructure/redis/redis-resource-queue-store.js';
import { RedisRunPauseStore } from '../../src/harness/infrastructure/redis/redis-run-pause-store.js';
import { ReservationId, SystemClock, TenantId } from '../../src/kernel/index.js';
import { PolicyCache } from '../../src/limits/application/policy-cache.js';
import { LimitSurface } from '../../src/limits/domain/resource-key.js';
import { TakeOutcome } from '../../src/limits/domain/verdict.js';
import { PostgresPolicyStore } from '../../src/limits/infrastructure/postgres/postgres-policy-store.js';
import { RedisRateLimitStore } from '../../src/limits/infrastructure/redis/redis-rate-limit-store.js';
import { redisKeys } from '../../src/redis-keys.js';
import { closeTestPool, seedTenant, testDb, truncateAll } from '../support/database.js';
import { closeTestRedis, flushTestRedis, testRedis } from '../support/redis.js';

const PREFIX = 'test';
const { rq } = redisKeys(PREFIX);
const WINDOW = { perTenant: 100, total: 100 };

/** What only the Redis queue does: keep its index honest against the interrupts, and put it back when Redis loses it. */
describe('redis resource queue', () => {
  let tenantId: string;
  const uow = () => new PgUnitOfWork(testDb() as never);
  const store = () => harnessStore(uow());
  const queue = () => new RedisResourceQueueStore(testRedis(), uow(), PREFIX, new RedisRunPauseStore(testRedis(), PREFIX, new SystemClock()));
  const runIds = () =>
    queue()
      .waiters('k', WINDOW)
      .then((waiters) => waiters.map((waiter) => waiter.runId));

  /** A run parked on `key`: the index told first, then the interrupt, unless `interrupt` is false. */
  async function park(
    runId: string,
    key = 'k',
    options: { interrupt?: boolean; parkedAt?: Date; rootRunId?: string } = {},
  ) {
    const rootRunId = options.rootRunId ?? runId;
    const { run } = await store().createRun({
      id: runId,
      tenantId,
      processKind: 'agent',
      processName: 'agent',
      definition: { kind: 'agent', name: 'agent', model: 'm' } as never,
      input: null,
      ...(rootRunId === runId ? {} : { rootRunId, parentRunId: rootRunId }),
    });
    const { frame } = await store().openFrame({
      runId,
      tenantId,
      key: 'turn:1',
      kind: 'agent.llm',
      input: null,
      leaseMs: 60_000,
    });
    const claims = [{ key, meter: 'api-call', estimate: 1 }];
    const interruptId = `int_${runId}`;
    await queue().addWaiter({
      interruptId,
      resourceKey: key,
      runId,
      rootRunId,
      tenantId,
      frameId: frame.id,
      claims,
      priority: 0,
      root: rootRunId === runId ? { createdAt: run.createdAt, firstGrantedAt: null } : null,
      parkedAt: options.parkedAt ?? new Date(),
    });
    if (options.interrupt !== false) {
      await store().openInterrupts([
        {
          id: interruptId,
          runId,
          rootRunId,
          tenantId,
          frameId: frame.id,
          kind: 'resource',
          key: 'resource:turn:1#1',
          payload: { resourceKey: key, frameKey: 'turn:1', attempt: 1, claims },
        },
      ]);
    }
    return interruptId;
  }

  beforeEach(async () => {
    await truncateAll();
    tenantId = await seedTenant();
    await flushTestRedis();
  });

  afterAll(async () => {
    await closeTestRedis();
    await closeTestPool();
  });

  test('a Redis that lost everything gets every open waiter back, and none that has closed', async () => {
    await park('run_a');
    await park('run_b');
    const closed = await park('run_c');
    await store().resolveInterrupt(closed, { closed: true }, null, 'cancelled');
    await queue().reconcile(new Date());

    await flushTestRedis();
    expect(await queue().keysWithWaiters(['k'])).toEqual([]);
    expect(await queue().reconcile(new Date())).toBe(2);
    expect((await runIds()).sort()).toEqual(['run_a', 'run_b']);
    expect(await queue().keysWithWaiters(['k'])).toEqual(['k']);
    expect(await queue().depth()).toEqual({ tenant: 2, platform: 0 });
  });

  test('a server that is not the one the index was kept on is checked at once; the same one only after the backstop', async () => {
    await park('run_a');
    const now = new Date();
    expect(await queue().reconcile(now)).toBe(0);
    await testRedis().del(rq('waiter', 'int_run_a'));

    // Unchanged and checked a moment ago: nothing looks.
    expect(await queue().reconcile(new Date(now.getTime() + 1_000))).toBe(0);
    // A failover or restart: the identity no longer matches.
    await testRedis().set(rq('epoch'), 'another-server:another-replid');
    expect(await queue().reconcile(new Date(now.getTime() + 2_000))).toBe(1);

    await testRedis().del(rq('waiter', 'int_run_a'));
    expect(await queue().reconcile(new Date(now.getTime() + 3_000))).toBe(0);
    expect(await queue().reconcile(new Date(now.getTime() + 2_000 + RECONCILE_BACKSTOP_MS))).toBe(
      1,
    );
  });

  test('an entry whose interrupt has not opened is passed over, and dropped once its park must have died', async () => {
    await park('run_young', 'k', { interrupt: false });
    await park('run_dead', 'k', {
      interrupt: false,
      parkedAt: new Date(Date.now() - PARK_GRACE_MS - 1_000),
    });
    await park('run_open');

    expect(await runIds()).toEqual(['run_open']);
    // The dead park's entry is gone; the young one is still waiting on its interrupt.
    expect(await testRedis().exists(rq('waiter', 'int_run_dead'))).toBe(0);
    expect(await testRedis().exists(rq('waiter', 'int_run_young'))).toBe(1);
    expect(await testRedis().get(rq('count', 'k'))).toBe('2');
  });

  test('an entry whose interrupt closed with nobody telling the index leaves it when a drain looks', async () => {
    const closed = await park('run_a');
    await park('run_b');
    await store().resolveInterrupt(closed, { closed: true }, null, 'cancelled');
    expect(await runIds()).toEqual(['run_b']);
    expect(await testRedis().get(rq('count', 'k'))).toBe('1');
  });

  test("a child's waiter sorts by its root's age, looked up when it parks", async () => {
    await park('run_root_old', 'other');
    await new Promise((resolve) => setTimeout(resolve, 5));
    await park('run_young');
    await park('run_child', 'k', { rootRunId: 'run_root_old' });
    const [first] = await queue().waiters('k', { perTenant: 1, total: 1 });
    expect(first?.runId).toBe('run_child');
  });

  test("the limiter's take sees who waits on the queue's keys", async () => {
    const bus = new MemoryEventBus();
    const repository = new PostgresPolicyStore(uow());
    await repository.put({
      pattern: `${tenantId}::k`,
      capacity: 10,
      refillAmount: 1,
      refillPeriodMs: 1_000,
    });
    const limiter = new RedisRateLimitStore(testRedis(), new PolicyCache(repository, bus, bus), {
      leaseMs: 60_000,
      prefix: PREFIX,
    });
    const take = () =>
      limiter.take(
        {
          tenantId: TenantId.from(tenantId),
          reservationId: ReservationId.create(),
          surface: LimitSurface.Tool,
          costs: [{ resourceKey: `${tenantId}::k`, cost: 1 }],
        },
        [`${tenantId}::k`],
      );

    expect((await take()).outcome).toBe(TakeOutcome.Granted);
    const parked = await park('run_a', `${tenantId}::k`);
    expect(await take()).toEqual({ outcome: TakeOutcome.Queued, resourceKey: `${tenantId}::k` });
    await queue().removeWaiters([parked]);
    expect((await take()).outcome).toBe(TakeOutcome.Granted);
  });
});

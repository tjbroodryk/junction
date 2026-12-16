import { sql } from 'drizzle-orm';
import { PgUnitOfWork } from '../../src/database/unit-of-work.js';
import { MemoryEventBus } from '../../src/event-bus/infrastructure/memory/memory-event-bus.js';
import { RateLimiterGate } from '../../src/harness/infrastructure/limits/rate-limiter-gate.js';
import { SystemClock } from '../../src/kernel/index.js';
import { PolicyCache } from '../../src/limits/application/policy-cache.js';
import { RateLimiter } from '../../src/limits/application/rate-limiter.js';
import { PostgresPolicyStore } from '../../src/limits/infrastructure/postgres/postgres-policy-store.js';
import { RedisRateLimitStore } from '../../src/limits/infrastructure/redis/redis-rate-limit-store.js';
import { LEASE_MS, resourceGateContract } from '../limits/resource-gate-contract.js';
import { closeTestPool, seedTenant, testDb, truncateAll } from '../support/database.js';
import { closeTestRedis, flushTestRedis, testRedis } from '../support/redis.js';

resourceGateContract('redis', async () => {
  const bus = new MemoryEventBus();
  const policiesRepo = new PostgresPolicyStore(new PgUnitOfWork(testDb() as never));
  // Remade on reset: the test writes policies straight to the table, with no signal to drop them.
  let gate = make();
  function make() {
    const store = new RedisRateLimitStore(testRedis(), new PolicyCache(policiesRepo, bus, bus), {
      leaseMs: LEASE_MS,
      prefix: 'test',
    });
    return new RateLimiterGate(new RateLimiter(store), new SystemClock());
  }
  const tenantId = await seedTenant();
  let policies = 0;
  return {
    get gate() {
      return gate;
    },
    key: (name) => `${tenantId}::${name}`,
    policy: async (key, policy) => {
      policies += 1;
      await testDb().execute(
        sql`INSERT INTO rate_limit_policy (id, tenant_id, pattern, capacity, refill_amount, refill_period_ms, returns_on_release, horizon_ms)
              VALUES (${`pol_contract${policies}`}, ${tenantId}, ${key},
                      ${String(policy.capacity)}, ${String(policy.refillAmount)}, ${policy.refillPeriodMs},
                      ${policy.returnsOnRelease ?? false}, ${policy.horizonMs ?? null})`,
      );
    },
    wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
    reset: async () => {
      await truncateAll();
      await seedTenant();
      await flushTestRedis();
      gate = make();
    },
    close: async () => {
      await closeTestRedis();
      await closeTestPool();
    },
  };
});

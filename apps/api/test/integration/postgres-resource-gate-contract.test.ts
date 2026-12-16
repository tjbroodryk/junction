import { sql } from 'drizzle-orm';
import { RateLimiterGate } from '../../src/harness/infrastructure/limits/rate-limiter-gate.js';
import { SystemClock } from '../../src/kernel/index.js';
import { LEASE_MS, resourceGateContract } from '../limits/resource-gate-contract.js';
import { closeTestPool, seedTenant, testDb, testLimiter, truncateAll } from '../support/database.js';

resourceGateContract('postgres', async () => {
  const limiter = testLimiter({ reservationLeaseMs: LEASE_MS });
  const tenantId = await seedTenant();
  let policies = 0;
  return {
    gate: new RateLimiterGate(limiter, new SystemClock()),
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
    },
    close: closeTestPool,
  };
});

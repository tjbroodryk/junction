import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { ReservationId, TenantId } from '../../src/kernel/index.js';
import { LimitSurface } from '../../src/limits/domain/resource-key.js';
import { TakeOutcome } from '../../src/limits/domain/verdict.js';
import { closeTestPool, seedTenant, testDb, testLimiter, truncateAll } from '../support/database.js';

const A = 'ten_defaultsa000000000000';
const B = 'ten_defaultsb000000000000';

let n = 0;
async function policy(pattern: string, capacity: number, owner: string | null = null) {
  n += 1;
  await testDb().execute(
    sql`INSERT INTO rate_limit_policy (id, tenant_id, pattern, capacity, refill_amount, refill_period_ms)
        VALUES (${`pol_defaults${n}`}, ${owner}, ${pattern}, ${String(capacity)}, '1', 3600000)`,
  );
}

describe('the install’s default policies for every tenant', () => {
  const limiter = testLimiter({ reservationLeaseMs: 60_000 });
  const take = (tenant: string, key: string, cost = 1) =>
    limiter.take({
      tenantId: TenantId.from(tenant),
      reservationId: ReservationId.create(),
      surface: LimitSurface.Tool,
      costs: [{ resourceKey: `${tenant}::${key}`, cost }],
    });

  beforeEach(async () => {
    await truncateAll();
    await seedTenant(A);
    await seedTenant(B);
  });
  afterAll(closeTestPool);

  test('govern each tenant on its own bucket', async () => {
    await policy('defaults::github:api', 2);
    expect((await take(A, 'github:api', 2)).outcome).toBe(TakeOutcome.Granted);
    expect((await take(A, 'github:api')).outcome).toBe(TakeOutcome.Throttled);
    // B has drawn nothing: the policy is shared, the capacity is not.
    expect((await take(B, 'github:api', 2)).outcome).toBe(TakeOutcome.Granted);
    expect((await take(A, 'github:api', 3)).outcome).toBe(TakeOutcome.Impossible);
  });

  test("a tenant's own policy wins on an equal pattern, and only for that tenant", async () => {
    await policy('defaults::github:api', 2);
    await policy(`${A}::github:api`, 10, A);
    expect((await take(A, 'github:api', 10)).outcome).toBe(TakeOutcome.Granted);
    expect((await take(B, 'github:api', 3)).outcome).toBe(TakeOutcome.Impossible);
  });

  test('a more specific default beats a broader policy of the tenant’s own', async () => {
    await policy('defaults::github:api', 2);
    await policy(`${A}::*`, 100, A);
    expect((await take(A, 'github:api', 3)).outcome).toBe(TakeOutcome.Impossible);
    expect((await take(A, 'customer:acme', 50)).outcome).toBe(TakeOutcome.Granted);
  });

  test('never govern the platform’s shared keys', async () => {
    await policy('defaults::*', 1);
    const verdict = await limiter.take({
      tenantId: TenantId.from(A),
      reservationId: ReservationId.create(),
      surface: LimitSurface.Llm,
      costs: [{ resourceKey: 'platform::llm::anthropic::claude-sonnet-5::api-call', cost: 5 }],
    });
    expect(verdict.outcome).toBe(TakeOutcome.Granted);
  });

  test('settle refunds by the same policy the take used', async () => {
    await policy('defaults::github:api', 4);
    const verdict = await take(A, 'github:api', 4);
    if (verdict.outcome !== TakeOutcome.Granted) throw new Error('not granted');
    await limiter.settle(verdict.reservationId, { [`${A}::github:api`]: 1 });
    expect((await take(A, 'github:api', 3)).outcome).toBe(TakeOutcome.Granted);
  });
});

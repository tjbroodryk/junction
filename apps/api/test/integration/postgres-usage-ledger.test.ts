import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { PgUnitOfWork } from '../../src/database/unit-of-work.js';
import { PostgresUsageLedger } from '../../src/usage/infrastructure/postgres/postgres-usage-ledger.js';
import { closeTestPool, seedTenant, testDb, truncateAll } from '../support/database.js';

describe('postgres usage ledger', () => {
  let tenantId: string;
  const ledger = () => new PostgresUsageLedger(new PgUnitOfWork(testDb() as never));
  const usage = (inputTokens: number, outputTokens: number) => ({ inputTokens, outputTokens, reasoningTokens: 0, cacheReadInputTokens: 0, cacheWriteInputTokens: 0 });

  beforeEach(async () => {
    await truncateAll();
    tenantId = await seedTenant();
  });

  afterAll(async () => {
    await closeTestPool();
  });

  test('records once per call and sums by model and payer', async () => {
    const entry = { tenantId, provider: 'anthropic', usage: usage(100, 10), costMicros: 450 };
    await ledger().record({ ...entry, id: 'frm_1:1', modelId: 'sonnet', credentialSource: 'tenant' });
    await ledger().record({ ...entry, id: 'frm_1:1', modelId: 'sonnet', credentialSource: 'tenant' });
    await ledger().record({ ...entry, id: 'frm_2:1', modelId: 'sonnet', credentialSource: 'tenant' });
    await ledger().record({ ...entry, id: 'frm_3:1', modelId: 'haiku', credentialSource: 'platform', costMicros: 50 });

    const summary = await ledger().summary(tenantId, new Date(Date.now() - 60_000), new Date(Date.now() + 60_000));
    expect(summary).toMatchObject({ calls: 3, costMicros: 950, usage: { inputTokens: 300, outputTokens: 30 } });
    expect(summary.byModel.map((group) => [group.modelId, group.credentialSource, group.calls])).toEqual([
      ['sonnet', 'tenant', 2],
      ['haiku', 'platform', 1],
    ]);
    expect((await ledger().summary(tenantId, new Date(Date.now() + 60_000), new Date(Date.now() + 120_000))).calls).toBe(0);
  });

  test('finished days are rolled up once, and a summary reads them without changing its answer', async () => {
    const DAY = 86_400_000;
    const today = Math.floor(Date.now() / DAY) * DAY;
    // A call at noon on each of the last four days, two on the day before yesterday, and one an hour ago.
    const at = [today - 4 * DAY, today - 3 * DAY, today - 2 * DAY, today - 2 * DAY, today - DAY].map((day) => day + 12 * 60 * 60_000);
    at.push(Date.now() - 60 * 60_000);
    for (const [index, time] of at.entries()) {
      await ledger().record({ id: `frm_${index}:1`, tenantId, provider: 'anthropic', modelId: 'sonnet', credentialSource: 'tenant', usage: usage(10, 1), costMicros: 100 });
      await testDb().execute(sql`UPDATE usage_record SET recorded_at = ${new Date(time).toISOString()}::timestamptz WHERE attempt_id = ${`frm_${index}:1`}`);
    }
    // From mid-morning four days ago: a part day at the front, then whole days, then today.
    const from = new Date(today - 4 * DAY + 10 * 60 * 60_000);
    const to = new Date(Date.now() + 60_000);
    const before = await ledger().summary(tenantId, from, to);
    expect(before).toMatchObject({ calls: 6, costMicros: 600 });

    expect(await ledger().rollUp(new Date())).toBeGreaterThan(0);
    expect(await ledger().rollUp(new Date())).toBe(0);
    expect(await ledger().summary(tenantId, from, to)).toEqual(before);

    // Whole days rolled up are read from the rollup: altering their raw rows now changes nothing. (The part
    // day at the front is still read raw, and so is yesterday before 01:00 UTC, so neither is touched.)
    await testDb().execute(sql`
      UPDATE usage_record SET cost_micros = 0
      WHERE recorded_at >= ${new Date(today - 3 * DAY).toISOString()}::timestamptz AND recorded_at < ${new Date(today - DAY).toISOString()}::timestamptz
    `);
    expect((await ledger().summary(tenantId, from, to)).costMicros).toBe(600);
  });
});

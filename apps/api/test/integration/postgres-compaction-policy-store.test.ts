import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { PgUnitOfWork } from '../../src/database/unit-of-work.js';
import { PostgresCompactionPolicyStore } from '../../src/harness/infrastructure/postgres/postgres-compaction-policy-store.js';
import { closeTestPool, seedTenant, testDb, truncateAll } from '../support/database.js';

describe('postgres compaction policy store', () => {
  let tenantId: string;
  const store = () => new PostgresCompactionPolicyStore(new PgUnitOfWork(testDb() as never));

  beforeEach(async () => {
    await truncateAll();
    tenantId = await seedTenant();
  });

  afterAll(async () => {
    await closeTestPool();
  });

  test('puts, overwrites in place, lists by name, and deletes', async () => {
    await store().put(tenantId, 'tight', { strategy: 'truncate', keepRecent: 2 });
    await store().put(tenantId, 'default', { strategy: 'summarize' });
    const overwritten = await store().put(tenantId, 'tight', { strategy: 'clear_tool_results' });
    expect(overwritten.policy).toEqual({ strategy: 'clear_tool_results' });

    expect((await store().list(tenantId)).map((stored) => stored.name)).toEqual(['default', 'tight']);
    expect((await store().get(tenantId, 'tight'))?.policy.strategy).toBe('clear_tool_results');
    expect(await store().get('ten_other0000000000000000', 'tight')).toBeNull();

    expect(await store().remove(tenantId, 'tight')).toBe(true);
    expect(await store().remove(tenantId, 'tight')).toBe(false);
    expect(await store().get(tenantId, 'tight')).toBeNull();
  });
});

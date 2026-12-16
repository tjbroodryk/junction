import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { PgUnitOfWork } from '../../src/database/unit-of-work.js';
import { PostgresDedupeStore } from '../../src/harness/infrastructure/postgres/postgres-dedupe-store.js';
import { closeTestPool, seedTenant, testDb, truncateAll } from '../support/database.js';

describe('postgres dedupe store', () => {
  let tenantId: string;
  const store = () => new PostgresDedupeStore(new PgUnitOfWork(testDb() as never));
  const claim = (runId: string, key = 'ana', window = '2026-10-11') => store().take({ tenantId, workflowName: 'digest', nodeId: 'once', key, window, runId });

  beforeEach(async () => {
    await truncateAll();
    tenantId = await seedTenant();
  });

  afterAll(async () => {
    await closeTestPool();
  });

  test('one run wins a key and window, even racing, and its retry still holds it', async () => {
    const results = await Promise.all(['run_a', 'run_b', 'run_c', 'run_d'].map((runId) => claim(runId)));
    expect(results.filter(Boolean)).toHaveLength(1);
    const winner = ['run_a', 'run_b', 'run_c', 'run_d'][results.indexOf(true)] as string;
    expect(await claim(winner)).toBe(true);
  });

  test('another key or window is a separate claim', async () => {
    expect(await claim('run_a')).toBe(true);
    expect(await claim('run_b', 'bo')).toBe(true);
    expect(await claim('run_c', 'ana', '2026-10-12')).toBe(true);
    expect(await claim('run_d')).toBe(false);
  });
});

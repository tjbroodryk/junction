import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { PgUnitOfWork } from '../../src/database/unit-of-work.js';
import { PostgresCollectionStore } from '../../src/harness/infrastructure/postgres/postgres-collection-store.js';
import { closeTestPool, seedTenant, testDb, truncateAll } from '../support/database.js';

describe('postgres collection store', () => {
  let tenantId: string;
  const store = () => new PostgresCollectionStore(new PgUnitOfWork(testDb() as never));
  const append = (n: number, runId = `run_${n}`) => store().append({ tenantId, collection: 'c', item: { n }, runId, nodePath: 'add' });

  beforeEach(async () => {
    await truncateAll();
    tenantId = await seedTenant();
    await store().put(tenantId, 'c', { maxItems: 100, workflow: { kind: 'workflow', schemaVersion: 1, name: 'w', inputSchema: {}, nodes: [], output: null } }, null);
  });

  afterAll(async () => {
    await closeTestPool();
  });

  test('appends once per run and node, and counts what is waiting', async () => {
    expect(await append(1)).toBe(1);
    expect(await append(1)).toBe(1);
    expect(await append(2)).toBe(2);
  });

  test('racing flushes never share an item, and every item is claimed once', async () => {
    for (let n = 0; n < 30; n += 1) await append(n);
    const claims = await Promise.all(['f1', 'f2', 'f3'].map((flushId) => store().take(tenantId, 'c', flushId)));
    const claimed = claims.flat().map(({ item }) => (item as { n: number }).n);
    expect(claimed.sort((a, b) => a - b)).toEqual(Array.from({ length: 30 }, (_, n) => n));
    expect(await store().pending(tenantId, 'c')).toBe(0);
  });

  test('a claim comes back in arrival order, and a released claim is waiting again', async () => {
    for (const n of [3, 1, 2]) await append(n);
    const claimed = await store().take(tenantId, 'c', 'f1');
    expect(claimed.map(({ item }) => item)).toEqual([{ n: 3 }, { n: 1 }, { n: 2 }]);
    expect(claimed.every(({ appendedAt }) => appendedAt instanceof Date && !Number.isNaN(appendedAt.getTime()))).toBe(true);
    await store().release('f1');
    expect(await store().pending(tenantId, 'c')).toBe(3);
  });

  test('a claim of exactly n takes the oldest n, or nothing when fewer are free', async () => {
    for (let n = 0; n < 5; n += 1) await append(n);
    expect((await store().take(tenantId, 'c', 'f1', 3)).map(({ item }) => item)).toEqual([{ n: 0 }, { n: 1 }, { n: 2 }]);
    expect(await store().take(tenantId, 'c', 'f2', 3)).toEqual([]);
    expect(await store().pending(tenantId, 'c')).toBe(2);
  });

  test('due lists collections whose next flush has passed', async () => {
    const past = new Date(Date.now() - 1_000);
    await store().setNextFlush(tenantId, 'c', past);
    expect(await store().due(new Date(), 10)).toEqual([{ tenantId, name: 'c' }]);
    await store().setNextFlush(tenantId, 'c', new Date(Date.now() + 60_000));
    expect(await store().due(new Date(), 10)).toEqual([]);
  });
});

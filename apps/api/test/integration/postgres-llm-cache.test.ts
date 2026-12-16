import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { PgUnitOfWork } from '../../src/database/unit-of-work.js';
import { PostgresLlmCache } from '../../src/harness/infrastructure/postgres/postgres-llm-cache.js';
import { closeTestPool, seedTenant, testDb, truncateAll } from '../support/database.js';

describe('postgres llm cache', () => {
  let tenantId: string;
  const cache = () => new PostgresLlmCache(new PgUnitOfWork(testDb() as never));
  const turn = (text: string) => ({
    chunks: [{ type: 'text-delta', id: 't0', delta: text }] as never,
    finishReason: 'stop' as const,
    modelId: 'primary',
    inputTokens: 10,
    outputTokens: 2,
  });
  const at = (offsetMs: number) => new Date(Date.UTC(2026, 9, 12) + offsetMs);

  beforeEach(async () => {
    await truncateAll();
    tenantId = await seedTenant();
  });

  afterAll(async () => {
    await closeTestPool();
  });

  test('a live entry is read back; an expired one, or another tenant, reads as nothing', async () => {
    await cache().put(tenantId, 'k1', turn('hello'), at(60_000));
    expect(await cache().get(tenantId, 'k1', at(0))).toEqual(turn('hello'));
    expect(await cache().get(tenantId, 'k1', at(60_000))).toBeNull();
    expect(await cache().get('ten_other0000000000000000', 'k1', at(0))).toBeNull();
  });

  test('a later result overwrites, and prune deletes only what has expired', async () => {
    await cache().put(tenantId, 'k1', turn('old'), at(1_000));
    await cache().put(tenantId, 'k1', turn('new'), at(120_000));
    await cache().put(tenantId, 'k2', turn('gone'), at(1_000));
    expect(await cache().get(tenantId, 'k1', at(60_000))).toEqual(turn('new'));

    expect(await cache().prune(at(60_000), 100)).toBe(1);
    expect(await cache().get(tenantId, 'k1', at(60_000))).toEqual(turn('new'));
  });
});

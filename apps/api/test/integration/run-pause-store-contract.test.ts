import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { PgUnitOfWork } from '../../src/database/unit-of-work.js';
import type { RunPauseStore } from '../../src/harness/application/ports.js';
import { PostgresRunPauseStore } from '../../src/harness/infrastructure/postgres/postgres-run-pause-store.js';
import { RedisRunPauseStore } from '../../src/harness/infrastructure/redis/redis-run-pause-store.js';
import { SystemClock } from '../../src/kernel/index.js';
import { closeTestPool, seedTenant, testDb, truncateAll } from '../support/database.js';
import { closeTestRedis, flushTestRedis, testRedis } from '../support/redis.js';

const OTHER = 'ten_other000000000000000';

/** What both pause stores promise: Postgres's `run_pause` and Redis's hash per tenant. */
function runPausesContract(name: string, make: () => RunPauseStore, reset: () => Promise<void>) {
  describe(`run pauses: ${name}`, () => {
    let tenantId: string;

    beforeEach(async () => {
      await reset();
      tenantId = await seedTenant();
      await seedTenant(OTHER);
    });

    test("a tenant's pause and a group's are one each, kept with the first reason and time", async () => {
      const pauses = make();
      const first = await pauses.pause(tenantId, 'batch', 'first');
      const again = await pauses.pause(tenantId, 'batch', 'second');
      expect(again.reason).toBe('first');
      expect(again.pausedAt.getTime()).toBe(first.pausedAt.getTime());

      await pauses.pause(tenantId, null, 'operator');
      await pauses.pause(tenantId, null, 'again');
      const listed = await pauses.list(tenantId);
      expect(listed).toHaveLength(2);
      expect(listed.find((pause) => pause.groupKey === null)).toMatchObject({ tenantId, reason: 'operator' });
      expect(listed.find((pause) => pause.groupKey === 'batch')).toMatchObject({ tenantId, reason: 'first' });
      expect(await pauses.list(OTHER)).toEqual([]);
    });

    test('resuming lifts only that scope, once', async () => {
      const pauses = make();
      await pauses.pause(tenantId, null, null);
      await pauses.pause(tenantId, 'batch', null);
      expect(await pauses.resume(tenantId, null)).toBe(true);
      expect(await pauses.resume(tenantId, null)).toBe(false);
      expect((await pauses.list(tenantId)).map((pause) => pause.groupKey)).toEqual(['batch']);
      expect(await pauses.resume(OTHER, 'batch')).toBe(false);
    });

    test("every tenant's pauses at once, and a tenant with none left is gone from them", async () => {
      const pauses = make();
      expect(await pauses.listAll()).toEqual([]);
      await pauses.pause(tenantId, null, null);
      await pauses.pause(tenantId, 'batch', null);
      await pauses.pause(OTHER, 'theirs', null);
      expect((await pauses.listAll()).map((pause) => `${pause.tenantId}/${pause.groupKey}`).sort()).toEqual([`${OTHER}/theirs`, `${tenantId}/batch`, `${tenantId}/null`].sort());

      await pauses.resume(tenantId, null);
      await pauses.resume(tenantId, 'batch');
      expect((await pauses.listAll()).map((pause) => pause.tenantId)).toEqual([OTHER]);
    });

    test('a group whose key looks like the tenant marker is still a group', async () => {
      const pauses = make();
      await pauses.pause(tenantId, 't', null);
      expect((await pauses.list(tenantId)).map((pause) => pause.groupKey)).toEqual(['t']);
    });
  });
}

const uow = () => new PgUnitOfWork(testDb() as never);

runPausesContract('postgres', () => new PostgresRunPauseStore(uow(), new SystemClock()), truncateAll);
runPausesContract('redis', () => new RedisRunPauseStore(testRedis(), 'test', new SystemClock()), async () => {
  await truncateAll();
  await flushTestRedis();
});

afterAll(async () => {
  await closeTestRedis();
  await closeTestPool();
});

import { PgUnitOfWork } from '../../src/database/unit-of-work.js';
import { harnessStore } from '../support/stores.js';
import { RedisResourceQueueStore } from '../../src/harness/infrastructure/redis/redis-resource-queue-store.js';
import { RedisRunPauseStore } from '../../src/harness/infrastructure/redis/redis-run-pause-store.js';
import { SystemClock } from '../../src/kernel/index.js';
import { resourceQueueStoreContract } from '../harness/resource-queue-store-contract.js';
import { closeTestPool, seedTenant, testDb, truncateAll } from '../support/database.js';
import { closeTestRedis, flushTestRedis, testRedis } from '../support/redis.js';

resourceQueueStoreContract('redis', async () => {
  const uow = new PgUnitOfWork(testDb() as never);
  const pauses = new RedisRunPauseStore(testRedis(), 'test', new SystemClock());
  return {
    queue: new RedisResourceQueueStore(testRedis(), uow, 'test', pauses),
    store: harnessStore(uow),
    pauses,
    tenant: (id) => seedTenant(id),
    reset: async () => {
      await truncateAll();
      await flushTestRedis();
    },
    close: async () => {
      await closeTestRedis();
      await closeTestPool();
    },
  };
}, { pauses: true });

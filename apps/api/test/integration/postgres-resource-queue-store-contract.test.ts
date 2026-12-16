import { PgUnitOfWork } from '../../src/database/unit-of-work.js';
import { harnessStore } from '../support/stores.js';
import { PostgresResourceQueueStore } from '../../src/harness/infrastructure/postgres/postgres-resource-queue-store.js';
import { PostgresRunPauseStore } from '../../src/harness/infrastructure/postgres/postgres-run-pause-store.js';
import { SystemClock } from '../../src/kernel/index.js';
import { resourceQueueStoreContract } from '../harness/resource-queue-store-contract.js';
import { closeTestPool, seedTenant, testDb, truncateAll } from '../support/database.js';

resourceQueueStoreContract('postgres', async () => {
  const uow = new PgUnitOfWork(testDb() as never);
  return {
    queue: new PostgresResourceQueueStore(uow),
    store: harnessStore(uow),
    pauses: new PostgresRunPauseStore(uow, new SystemClock()),
    tenant: (id) => seedTenant(id),
    reset: truncateAll,
    close: closeTestPool,
  };
}, { pauses: true });

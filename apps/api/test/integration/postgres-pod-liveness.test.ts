import { sql } from 'drizzle-orm';
import { PostgresPodLiveness } from '../../src/harness/infrastructure/postgres/postgres-pod-liveness.js';
import { podLivenessContract } from '../harness/pod-liveness-contract.js';
import { TEST_URL, closeTestPool, testDb } from '../support/database.js';

podLivenessContract('postgres', async () => ({
  make: () => new PostgresPodLiveness(TEST_URL, testDb() as never),
  kill: async (podId) => {
    await testDb().execute(sql`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = ${`junction liveness ${podId}`}`);
  },
  pushes: false,
  close: closeTestPool,
}));

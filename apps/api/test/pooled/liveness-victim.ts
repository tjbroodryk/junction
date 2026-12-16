/**
 * A pod to kill: proves itself alive with the liveness named on the command
 * line, through `TEST_POOLED_DATABASE_URL`, prints its registration meta and
 * waits to be SIGKILLed. A real process dying, so nothing is cleaned up.
 *
 *   bun test/pooled/liveness-victim.ts <postgres|heartbeat> <podId>
 */
import { drizzle } from 'drizzle-orm/node-postgres';
import { databasePool } from '../../src/database/database.module.js';
import * as schema from '../../src/database/schema.js';
import { PostgresHeartbeatLiveness } from '../../src/harness/infrastructure/postgres/postgres-heartbeat-liveness.js';
import { PostgresPodLiveness } from '../../src/harness/infrastructure/postgres/postgres-pod-liveness.js';
import { POOLED_URL, POOLED_TTL_MS } from './support.js';

const [kind, podId] = process.argv.slice(2);
if (!podId) {
  throw new Error('usage: liveness-victim.ts <postgres|heartbeat> <podId>');
}
const db = drizzle(databasePool(POOLED_URL, { max: 2, synchronousCommit: 'off', pooler: 'transaction' }), { schema });
const liveness = kind === 'heartbeat' ? new PostgresHeartbeatLiveness(db, { ttlMs: POOLED_TTL_MS }) : new PostgresPodLiveness(POOLED_URL, db);
void liveness.start(podId, { departed: () => undefined, lost: () => undefined, restored: () => undefined }).then((meta) => {
  console.log(JSON.stringify(meta));
  setInterval(() => undefined, 60_000);
});

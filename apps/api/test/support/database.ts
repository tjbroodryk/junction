import { drizzle } from 'drizzle-orm/node-postgres';
import { sql } from 'drizzle-orm';
import pg from 'pg';
import * as schema from '../../src/database/schema.js';
import { oneQueryAtATime } from '../../src/database/database.module.js';
import { DEFAULT_LEASES } from '../../src/leases.js';
import { RateLimiter } from '../../src/limits/application/rate-limiter.js';
import { PostgresRateLimitStore } from '../../src/limits/infrastructure/postgres/postgres-rate-limit-store.js';

/**
 * The suite's own database handle.
 *
 * Points at `junction_test`, which the compose file creates alongside the
 * development one. Sharing a single database between the two is how a test run
 * quietly deletes an afternoon of local state, which is the whole reason
 * `apply-migrations.sh` loops over a pair.
 */
export const TEST_URL =
  process.env.TEST_DATABASE_URL ??
  'postgres://junction:junction@localhost:5433/junction_test';

let pool: pg.Pool | null = null;

export function testPool(): pg.Pool {
  if (!pool) {
    pool = new pg.Pool({ connectionString: TEST_URL, max: 8 });
    pool.on('connect', oneQueryAtATime);
  }
  return pool;
}

export function testDb(): ReturnType<typeof drizzle<typeof schema>> {
  return drizzle(testPool(), { schema });
}

/** The limiter on the suite's database, with only the config it reads. */
export function testLimiter(config: { reservationLeaseMs: number; rateLimitSyncCommit?: boolean }): RateLimiter {
  const read = {
    leases: { ...DEFAULT_LEASES, reservationMs: config.reservationLeaseMs },
    rateLimitSyncCommit: config.rateLimitSyncCommit ?? false,
    database: { synchronousCommit: 'off' },
  };
  return new RateLimiter(new PostgresRateLimitStore(testDb() as never, read as never));
}

/**
 * Every table, in the order a truncate has to walk them.
 *
 * `CASCADE` would make the order irrelevant and is deliberately not used: it
 * would also silently truncate a table somebody forgot to list here, which
 * turns "this list is out of date" from a failing test into invisible data
 * loss between suites.
 */
export const TABLES = [
  'event_delivery',
  'event_subscription',
  'event',
  'bus_signal',
  'usage_record',
  'tool_call',
  'stream_log',
  'llm_cache',
  'compaction_policy',
  'workflow_dedupe',
  'collection_item',
  'collection',
  'interrupt',
  'frame_event',
  'frame',
  'run',
  'run_idempotency',
  'pod',
  'pod_heartbeat',
  'sweep_lease',
  'wake_dedupe',
  'run_watcher',
  'usage_rollup',
  'usage_rollup_progress',
  'scheduled_wake',
  'run_group',
  'run_definition',
  'run_pause',
  'conversation_inbox',
  'message',
  'conversation',
  'conversation_identity',
  'resource_share',
  'resource_queue',
  'rate_limit_reservation',
  'rate_limit_bucket',
  'rate_limit_pace',
  'rate_limit_policy',
  'provider_credential',
  'secret',
  'deployment_config',
  'model_deployment',
  'tenant',
] as const;

/** Between assertions. Fast, and leaves the schema alone. */
export async function truncateAll(): Promise<void> {
  await testDb().execute(sql.raw(`TRUNCATE ${TABLES.join(', ')} RESTART IDENTITY`));
}

export async function closeTestPool(): Promise<void> {
  await pool?.end();
  pool = null;
}

/** A tenant to hang fixtures off. Returns its id. */
export async function seedTenant(id = 'ten_test0000000000000000', keyMode: string | null = 'platform'): Promise<string> {
  await testDb().execute(
    sql`INSERT INTO tenant (id, key_mode) VALUES (${id}, ${keyMode})
        ON CONFLICT (id) DO NOTHING`,
  );
  return id;
}

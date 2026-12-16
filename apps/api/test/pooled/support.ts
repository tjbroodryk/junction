import { drizzle } from 'drizzle-orm/node-postgres';
import type pg from 'pg';
import { type Database, databasePool } from '../../src/database/database.module.js';
import * as schema from '../../src/database/schema.js';

/**
 * The suite's database through a transaction-mode pooler: PgBouncer from
 * the compose file's `pooler` profile, standing in for RDS Proxy. Unset, the
 * pooled tests are skipped.
 */
export const POOLED_URL = process.env.TEST_POOLED_DATABASE_URL ?? '';

export const POOLED_TTL_MS = 2_000;

/** A pod's pool through the pooler, as `JUNCTION_BACKEND=postgres-pooled` builds it. */
export function pooledDb(): { db: Database; pool: pg.Pool } {
  const pool = databasePool(POOLED_URL, { max: 4, synchronousCommit: 'off', pooler: 'transaction' });
  return { db: drizzle(pool, { schema }), pool };
}

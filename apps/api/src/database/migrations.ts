import { resolve } from 'node:path';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import pg from 'pg';

/** Where the migrations are, from `src/database` or `dist/database` alike. */
export const MIGRATIONS_DIR = resolve(__dirname, '../../drizzle');

/**
 * How long a migration waits for a table's lock before giving up and trying
 * again. A DDL statement queued behind a long transaction holds every query
 * on that table behind it; better to step back than to stall live traffic.
 */
const LOCK_TIMEOUT = '5s';
const ATTEMPTS = 5;

export interface MigrationResult {
  /** Migrations applied by this call; 0 when the database was up to date. */
  applied: number;
  files: number;
}

/**
 * Applies the migrations in `drizzle/meta/_journal.json` that the database
 * has not had, in order, once each: Drizzle's migrator, which records each
 * in `drizzle.__drizzle_migrations`. Everything pending goes in one
 * transaction, so a release lands whole or not at all.
 *
 * A session advisory lock serialises callers, so pods starting together
 * apply the set once and the rest find it done. Every statement runs under
 * `lock_timeout`; a migration that cannot get its lock is rolled back and
 * tried again a little later, up to ATTEMPTS times, then fails the release.
 */
export async function applyMigrations(
  url: string,
  options: { log?: (line: string) => void; /** Another folder in the same layout; for tests. */ folder?: string } = {},
): Promise<MigrationResult> {
  const folder = options.folder ?? MIGRATIONS_DIR;
  const journal = readMigrationFiles({ migrationsFolder: folder });
  const files = journal.length;
  const client = new pg.Client({ connectionString: url, application_name: 'junction migrate' });
  await client.connect();
  try {
    await client.query("SELECT pg_advisory_lock(hashtext('junction.migrate'))");
    await refuseForeignHistory(client, new Set(journal.map((migration) => migration.hash)));
    await client.query(`SET lock_timeout = '${LOCK_TIMEOUT}'`);

    const before = await appliedCount(client);
    for (let attempt = 1; ; attempt += 1) {
      try {
        await migrate(drizzle(client), { migrationsFolder: folder });
        break;
      } catch (error) {
        if (!isLockTimeout(error) || attempt >= ATTEMPTS) throw error;
        options.log?.(`a table lock was busy; rolled back, trying again (${attempt}/${ATTEMPTS - 1})`);
        await new Promise((done) => setTimeout(done, 2_000 * attempt));
      }
    }
    return { applied: (await appliedCount(client)) - before, files };
  } finally {
    await client.end().catch(() => undefined);
  }
}

async function appliedCount(client: pg.Client): Promise<number> {
  // Asked first and read second: a statement naming a table that is not there fails at planning, CASE or not.
  if (!(await exists(client, 'drizzle.__drizzle_migrations'))) return 0;
  const { rows } = await client.query<{ count: string }>('SELECT count(*) FROM drizzle.__drizzle_migrations');
  return Number(rows[0]?.count ?? 0);
}

async function exists(client: pg.Client, table: string): Promise<boolean> {
  const { rows } = await client.query<{ found: string | null }>('SELECT to_regclass($1)::text AS found', [table]);
  return rows[0]?.found != null;
}

/**
 * A database that has applied migrations these files do not have: one from
 * before they were squashed into one, on 2026-10-20. Applying the squashed
 * one over it would fail partway on tables already there, so it is refused
 * whole, saying so. Such a database is made again; nothing upgrades it.
 */
async function refuseForeignHistory(client: pg.Client, known: ReadonlySet<string>): Promise<void> {
  if (!(await exists(client, 'drizzle.__drizzle_migrations'))) return;
  const { rows } = await client.query<{ hash: string }>('SELECT hash FROM drizzle.__drizzle_migrations');
  const foreign = rows.filter((row) => !known.has(row.hash)).length;
  if (foreign > 0) {
    throw new Error(
      `This database has ${foreign} migration(s) these files do not know: it was migrated before they were squashed into one on 2026-10-20. Make it again, from empty.`,
    );
  }
}

/** SQLSTATE 55P03, whether pg's error or Drizzle's wrapping of it. */
function isLockTimeout(error: unknown): boolean {
  for (let current: unknown = error; current; current = (current as { cause?: unknown }).cause) {
    if ((current as { code?: unknown }).code === '55P03') return true;
  }
  return false;
}

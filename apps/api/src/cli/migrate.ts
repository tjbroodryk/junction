import { applyMigrations } from '../database/migrations.js';
import { fail, str, type Parsed } from './args.js';
import { dim, print } from './render.js';

/**
 * `junction migrate`: the `migrate` entrypoint by hand, against
 * `--database-url`, `DATABASE_MIGRATION_URL` or `DATABASE_URL`. An install runs the server's
 * `--migrate` instead.
 */
export async function migrate(parsed: Parsed): Promise<void> {
  const url = str(parsed.flags, 'database-url') ?? (process.env.DATABASE_MIGRATION_URL || process.env.DATABASE_URL);
  if (!url) {
    fail('migrate needs DATABASE_MIGRATION_URL or DATABASE_URL, or --database-url');
  }
  const result = await applyMigrations(url, { log: (line) => print(dim(line)) });
  print(result.applied === 0 ? `up to date (${result.files} migrations)` : `applied ${result.applied} migration(s)`);
}

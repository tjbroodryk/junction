import { Logger } from '@nestjs/common';
import { applyMigrations } from '../../database/migrations.js';
import { Entrypoint, type EntrypointContext, type EntrypointHandler } from '../entrypoint.js';

/**
 * Applies the migrations the database has not had (Drizzle's migrator). Before everything
 * else in the process, so a server asked for `--migrate --http` (the
 * default) reads a schema that is there. On its own (`--migrate`) it is the
 * release step: a Kubernetes Job, an ECS task, a CI step.
 */
@Entrypoint({ name: 'migrate', mode: 'job', priority: 0 })
export class MigrateEntrypoint implements EntrypointHandler {
  async run(ctx: EntrypointContext): Promise<void> {
    // Direct, past any pooler: the migrator holds a session advisory lock and SETs lock_timeout.
    const url = ctx.env.DATABASE_MIGRATION_URL || ctx.env.DATABASE_URL;
    if (!url) {
      throw new Error('migrate needs DATABASE_MIGRATION_URL or DATABASE_URL');
    }
    const result = await applyMigrations(url);
    Logger.log(result.applied === 0 ? `Schema up to date (${result.files} migrations)` : `Applied ${result.applied} migrations`, 'migrate');
  }
}

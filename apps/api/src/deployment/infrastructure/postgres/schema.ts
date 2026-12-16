import { sql } from 'drizzle-orm';
import { pgTable, text, timestamp } from 'drizzle-orm/pg-core';

/** The hash of the deployment config last applied. One row. */
export const deploymentConfig = pgTable('deployment_config', {
  id: text('id').primaryKey().default('current'),
  hash: text('hash').notNull(),
  appliedAt: timestamp('applied_at', { withTimezone: true })
    .notNull()
    .default(sql`now()`),
});

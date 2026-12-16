import { sql } from 'drizzle-orm';
import { integer, pgTable, text, timestamp } from 'drizzle-orm/pg-core';

/**
 * The fallback plugin's breaker: outage failures per model, counted across
 * every run, and when the model may be tried again. `key` is the model as a
 * tenant names it, prefixed with the tenant for a tenant's own.
 */
export const modelHealth = pgTable('model_health', {
  key: text('key').primaryKey(),
  failures: integer('failures').notNull().default(0),
  windowStartedAt: timestamp('window_started_at', { withTimezone: true }).notNull().default(sql`now()`),
  openUntil: timestamp('open_until', { withTimezone: true }),
});

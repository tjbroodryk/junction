import { sql } from 'drizzle-orm';
import { boolean, jsonb, pgTable, text, timestamp } from 'drizzle-orm/pg-core';

/**
 * A tenant: the label the deployer segments its work by, as requests name it
 * in `Junction-Tenant`. The row is written the first time one does, so the
 * tables that reference it have something to reference; nobody provisions it.
 *
 * Every other table in the database carries `tenant_id`, and every repository
 * method takes it as an explicit parameter rather than reading it from
 * anywhere ambient. That is not fussiness — see `caller.ts` for why a
 * request-scoped provider could not work here even if we wanted one.
 */
export const tenant = pgTable('tenant', {
  id: text('id').primaryKey(),
  /**
   * Whether platform credit may be spent for this tenant.
   * `byok_only` | `byok_preferred` | `platform`, or null for this install's
   * default (`platform.keyMode`), so changing the default reaches every
   * tenant that never chose.
   */
  keyMode: text('key_mode'),
  /** Listed under the deployment config's `tenants:`, which then owns its settings. */
  managed: boolean('managed').notNull().default(false),
  metadata: jsonb('metadata').notNull().default(sql`'{}'::jsonb`),
  createdAt: timestamp('created_at', { withTimezone: true })
    .notNull()
    .default(sql`now()`),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .notNull()
    .default(sql`now()`),
  /** Set rather than deleted: usage records outlive the account. */
  disabledAt: timestamp('disabled_at', { withTimezone: true }),
});

export type TenantRow = typeof tenant.$inferSelect;

import { sql } from 'drizzle-orm';
import { index, pgTable, text, timestamp } from 'drizzle-orm/pg-core';
import { tenant } from '../../../tenancy/infrastructure/postgres/schema.js';

/**
 * A model deployment of a supported model under an owner's name: a tenant's own
 * (its Azure deployment of `gpt-5`, say) or the platform's. The model it is
 * decides what it can do and costs; this says where it runs. Supported
 * models themselves are code and have no rows.
 */
export const modelDeployment = pgTable(
  'model_deployment',
  {
    /** `<tenant id>/<id>` for a tenant's, `<id>` for the platform's. */
    key: text('key').primaryKey(),
    id: text('id').notNull(),
    tenantId: text('tenant_id').references(() => tenant.id, { onDelete: 'cascade' }),
    /** The supported model it is. */
    model: text('model').notNull(),
    provider: text('provider').notNull(),
    /** What the provider calls it. */
    externalModelId: text('external_model_id').notNull(),
    credential: text('credential'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .default(sql`now()`),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .default(sql`now()`),
  },
  (table) => [index('model_deployment_tenant').on(table.tenantId)],
);

export type ModelDeploymentRow = typeof modelDeployment.$inferSelect;

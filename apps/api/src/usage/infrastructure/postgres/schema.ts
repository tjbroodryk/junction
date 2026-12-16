import { sql } from 'drizzle-orm';
import { bigint, boolean, date, index, integer, pgTable, primaryKey, text, timestamp } from 'drizzle-orm/pg-core';
import { tenant } from '../../../tenancy/infrastructure/postgres/schema.js';

/**
 * What a model call actually cost, one row per paid call, written as the call
 * ends. `attempt_id` is the frame attempt that made it and the insert ignores a
 * duplicate, so an attempt run again after a crash is recorded once. It is
 * not in the transaction that settles the reservation: the settle comes later,
 * when the step's frame closes.
 *
 * `cost_micros` is computed from the model row at write time and stored. Not
 * computed at read time, because a price change must not rewrite history — an
 * invoice already sent has to keep being reproducible.
 */
export const usageRecord = pgTable(
  'usage_record',
  {
    attemptId: text('attempt_id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenant.id, { onDelete: 'cascade' }),
    modelId: text('model_id').notNull(),
    provider: text('provider').notNull(),
    /** `tenant` or `platform`. Billing turns entirely on this. */
    credentialSource: text('credential_source').notNull(),

    inputTokens: integer('input_tokens').notNull().default(0),
    outputTokens: integer('output_tokens').notNull().default(0),
    reasoningTokens: integer('reasoning_tokens').notNull().default(0),
    cacheReadInputTokens: integer('cache_read_input_tokens').notNull().default(0),
    cacheWriteInputTokens: integer('cache_write_input_tokens').notNull().default(0),

    costMicros: bigint('cost_micros', { mode: 'number' }).notNull().default(0),

    recordedAt: timestamp('recorded_at', { withTimezone: true })
      .notNull()
      .default(sql`now()`),
  },
  (table) => [
    index('usage_record_tenant_recorded').on(table.tenantId, table.recordedAt),
  ],
);

export type UsageRecordRow = typeof usageRecord.$inferSelect;

/**
 * `usage_record` summed per tenant, UTC day, model and payer, for days that
 * have ended. A summary reads these for its whole days and the raw rows only
 * for the part days at its edges and what has not been rolled up yet, so its
 * cost is the days asked for, not the calls made in them.
 */
export const usageRollup = pgTable(
  'usage_rollup',
  {
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenant.id, { onDelete: 'cascade' }),
    day: date('day', { mode: 'string' }).notNull(),
    modelId: text('model_id').notNull(),
    provider: text('provider').notNull(),
    credentialSource: text('credential_source').notNull(),
    calls: bigint('calls', { mode: 'number' }).notNull().default(0),
    inputTokens: bigint('input_tokens', { mode: 'number' }).notNull().default(0),
    outputTokens: bigint('output_tokens', { mode: 'number' }).notNull().default(0),
    reasoningTokens: bigint('reasoning_tokens', { mode: 'number' }).notNull().default(0),
    cacheReadInputTokens: bigint('cache_read_input_tokens', { mode: 'number' }).notNull().default(0),
    cacheWriteInputTokens: bigint('cache_write_input_tokens', { mode: 'number' }).notNull().default(0),
    costMicros: bigint('cost_micros', { mode: 'number' }).notNull().default(0),
  },
  (table) => [primaryKey({ columns: [table.tenantId, table.day, table.modelId, table.provider, table.credentialSource] })],
);

/** How far `usage_rollup` goes: every `usage_record` before `rolled_through` is in it, and none after. One row. */
export const usageRollupProgress = pgTable('usage_rollup_progress', {
  id: boolean('id').primaryKey().default(true),
  rolledThrough: timestamp('rolled_through', { withTimezone: true }).notNull(),
});

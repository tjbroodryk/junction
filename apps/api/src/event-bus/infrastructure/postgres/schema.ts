import { sql } from 'drizzle-orm';
import { bigint, bigserial, index, integer, jsonb, pgTable, primaryKey, text, timestamp } from 'drizzle-orm/pg-core';

/**
 * The bus's tables, declared so the schema barrel sees them. The adapter
 * itself speaks raw SQL: the publish is one statement with two data-modifying
 * CTEs and a `pg_notify`, and the lease is `FOR UPDATE SKIP LOCKED`, neither
 * of which the query builder says more clearly. `docs/event-bus.md` explains
 * the shape.
 */
export const event = pgTable(
  'event',
  {
    seq: bigserial('seq', { mode: 'number' }).primaryKey(),
    id: text('id').notNull().unique('event_id_key'),
    type: text('type').notNull(),
    tenantId: text('tenant_id').notNull(),
    key: text('key'),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('event_created').on(table.createdAt)],
);

/**
 * Signals, for the polled bus (`PolledEventBus`), which has no NOTIFY to
 * carry them in: kept for a minute, read by every pod's poll from the last
 * `seq` it saw. `pod_id` is the pod a `signalTo` is for, or '' for every pod.
 */
export const busSignal = pgTable(
  'bus_signal',
  {
    seq: bigserial('seq', { mode: 'number' }).primaryKey(),
    podId: text('pod_id').notNull(),
    event: jsonb('event').$type<Record<string, unknown>>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('bus_signal_created').on(table.createdAt)],
);

export const eventSubscription = pgTable('event_subscription', {
  name: text('name').primaryKey(),
  topics: text('topics').array().notNull(),
  pattern: text('pattern').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const eventDelivery = pgTable(
  'event_delivery',
  {
    subscription: text('subscription')
      .notNull()
      .references(() => eventSubscription.name, { onDelete: 'cascade' }),
    eventSeq: bigint('event_seq', { mode: 'number' })
      .notNull()
      .references(() => event.seq, { onDelete: 'cascade' }),
    status: text('status').notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    availableAt: timestamp('available_at', { withTimezone: true }).notNull().defaultNow(),
    lastError: text('last_error'),
  },
  (table) => [
    primaryKey({ columns: [table.subscription, table.eventSeq] }),
    index('event_delivery_due').on(table.subscription, table.availableAt).where(sql`status = 'pending'`),
    index('event_delivery_event').on(table.eventSeq),
    // The prune of dead letters, by when they were given up on.
    index('event_delivery_dead').on(table.availableAt).where(sql`status = 'dead'`),
  ],
);

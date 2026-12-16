import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { tenant } from '../../../tenancy/infrastructure/postgres/schema.js';

/**
 * A token bucket over a *pattern* of resource keys.
 *
 * The two generated columns do all the matching work, and both are subtle
 * enough to be worth reading twice — they are defined in the migration that
 * made the table, because Drizzle cannot express `GENERATED ALWAYS AS …
 * STORED`, and mirrored here so queries can name them and the schema drift
 * test sees them.
 *
 * `match_like` turns `*` into `%` — **after** escaping LIKE's own `%` and `_`.
 * The order is the whole trick: a key like `user:u_42` contains an underscore,
 * which is LIKE's single-character wildcard, so escaping second would let
 * `user:u_42` match `user:uX42` and hand somebody else's bucket to a caller.
 *
 * `specificity` is the count of literal (non-wildcard) characters. The most
 * specific match wins, ties broken by `pattern ASC`, so resolution is total
 * and deterministic.
 */
export const rateLimitPolicy = pgTable(
  'rate_limit_policy',
  {
    id: text('id').primaryKey(),
    /** The tenant the owner names, or null for `platform` and `defaults`; for the cascade. Not part of the lookup. */
    tenantId: text('tenant_id').references(() => tenant.id, { onDelete: 'cascade' }),
    /** `ten_…::llm::anthropic::*::output-tokens`, `platform::llm::*::*::api-call`, `defaults::*`. */
    pattern: text('pattern').notNull(),
    /** Generated. The pattern's first `::` segment, always literal: a tenant id, `platform` or `defaults`. */
    owner: text('owner').generatedAlwaysAs(sql`split_part(pattern, '::', 1)`),
    /**
     * Generated. The `LIKE` form of `pattern`.
     *
     * `generatedAlwaysAs` so Drizzle leaves it out of every `INSERT` — Postgres
     * refuses a write to a generated column, and a repository that had to
     * remember not to supply it would eventually forget.
     *
     * Deliberately *not* `.notNull()`, even though the column is. Drizzle's
     * insert model decides "required" from `notNull && !hasDefault` and only
     * consults `generated` on the optional branch, so a `notNull` generated
     * column comes out required-on-insert — which is precisely the write
     * Postgres rejects. Leaving it nullable in the mirror is what excludes it.
     * The cost is that `$inferSelect` types it `string | null`; nothing reads
     * its value in TypeScript, only in SQL.
     *
     * The expression is duplicated from that migration, which is the
     * definition of record; this mirror is what lets queries and the schema
     * drift test see the column at all.
     */
    matchLike: text('match_like').generatedAlwaysAs(
      sql`replace(replace(replace(replace(pattern, '\\', '\\\\'), '%', '\\%'), '_', '\\_'), '*', '%')`,
    ),
    /** Generated. Literal characters, for "most specific wins". */
    specificity: integer('specificity').generatedAlwaysAs(
      sql`length(replace(pattern, '*', ''))`,
    ),

    capacity: numeric('capacity', { precision: 24, scale: 6 }).notNull(),
    refillAmount: numeric('refill_amount', { precision: 24, scale: 6 }).notNull(),
    refillPeriodMs: integer('refill_period_ms').notNull(),
    /** A concurrency key: a settle gives the whole take back. */
    returnsOnRelease: boolean('returns_on_release').notNull().default(false),
    /**
     * How far ahead a take may be booked; past it, the step queues and the
     * drain books it in fair order. Null takes the owner kind's default
     * (`DEFAULT_HORIZON_MS`). See `limits/domain/gcra.ts`.
     */
    horizonMs: integer('horizon_ms'),

    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .default(sql`now()`),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .default(sql`now()`),
  },
  (table) => [
    uniqueIndex('rate_limit_policy_pattern').on(table.pattern),
    // The LATERAL in `take` scans one owner's policies per key. An owner has
    // tens of rows, so this index is what keeps that a lookup rather than a
    // seq scan over every tenant's.
    index('rate_limit_policy_owner').on(table.owner, table.specificity),
    index('rate_limit_policy_tenant').on(table.tenantId).where(sql`${table.tenantId} IS NOT NULL`),
    check(
      'rate_limit_policy_owned',
      sql`position('::' IN ${table.pattern}) > 0 AND position('*' IN split_part(${table.pattern}, '::', 1)) = 0 AND ((split_part(${table.pattern}, '::', 1) IN ('platform', 'defaults') AND ${table.tenantId} IS NULL) OR split_part(${table.pattern}, '::', 1) = ${table.tenantId})`,
    ),
  ],
);

/**
 * A key's state. One row per resource key, created on its first take. Keys
 * are global, so every tenant charging a `platform::` key books on the same
 * row. See `limits/domain/gcra.ts` for what the two numbers mean.
 *
 * `numeric`, not `double precision`: `tat` moves by a fraction of a
 * millisecond per unit on a fast key, and those fractions have to add up
 * exactly over millions of takes.
 *
 * It holds **no copy** of capacity or rate. That is what makes a policy change
 * take effect on the next take rather than on the next write to this row.
 */
export const rateLimitBucket = pgTable(
  'rate_limit_bucket',
  {
    resourceKey: text('resource_key').primaryKey(),
    /** A rate key's theoretical arrival time, epoch ms. Null: never taken from, so full. */
    tat: numeric('tat', { precision: 24, scale: 6 }),
    /** A concurrency key's slots in use. */
    inUse: numeric('in_use', { precision: 24, scale: 6 }).notNull().default('0'),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .default(sql`now()`),
  },
);

/**
 * Each rate key's pace (`pace` in gcra.ts): what has gone out, as
 * `rate_limit_bucket.tat` is what was booked. A row of its own so a step
 * going out does not wait on the lock of a take booking the same key.
 */
export const rateLimitPace = pgTable('rate_limit_pace', {
  resourceKey: text('resource_key').primaryKey(),
  tat: numeric('tat', { precision: 24, scale: 6 }),
});

/**
 * What a take is holding, until the work it paid for is done.
 *
 * The reservation table is the price of reserving the *ceiling* for output
 * tokens rather than admitting on the bucket's current state. Every shipping
 * gateway does the latter, which means the request that busts the limit
 * completes and the next caller gets the 429 — correct for a proxy protecting
 * an upstream, and wrong here, where a bucket is a tenant's spending limit and
 * "your ceiling is a suggestion" is not a thing to tell somebody about their
 * own money.
 *
 * `id` is derived from the frame attempt (`reservationFor` in
 * `rate-limiter-gate.ts`), so the same attempt planned again asks for the
 * same reservation. That is the single most important durability property in
 * this table: a crash after the take's `COMMIT` costs a retry that takes
 * nothing, rather than a double debit.
 */
export const rateLimitReservation = pgTable(
  'rate_limit_reservation',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenant.id, { onDelete: 'cascade' }),
    /** `{ "<key>": <cost> }` — what was debited, so settle can refund exactly. */
    taken: jsonb('taken').notNull(),
    /** `{ "<key>": <amount> }` reported at settle. What billing reads. */
    used: jsonb('used'),
    /** `{ "<key>": <amount> }` that actually hit each bucket, after decay. */
    charged: jsonb('charged'),
    /** What this take was for. `llm` or `tool`; on the span, not on a label. */
    surface: text('surface').notNull(),
    takenAt: timestamp('taken_at', { withTimezone: true })
      .notNull()
      .default(sql`now()`),
    /** When the work it pays for may start: the time it was booked. A replay hands it back. */
    notBefore: timestamp('not_before', { withTimezone: true }),
    settledAt: timestamp('settled_at', { withTimezone: true }),
    /** After this, the sweeper refunds it in full. Err long — see the sweeper. */
    leaseUntil: timestamp('lease_until', { withTimezone: true }).notNull(),
    /** True when the sweeper closed it, its lease lapsed, rather than the work that took it. */
    leaseLapsed: boolean('lease_lapsed').notNull().default(false),
    /** When its work went out, by its keys' pace (`pace` in gcra.ts). Null until it does. */
    pacedAt: timestamp('paced_at', { withTimezone: true }),
  },
  (table) => [
    // The sweeper's query: unsettled and past its lease. Partial, so the index
    // stays the size of what is open rather than the size of history.
    index('rate_limit_reservation_open')
      .on(table.leaseUntil)
      .where(sql`${table.settledAt} IS NULL`),
    index('rate_limit_reservation_tenant').on(table.tenantId, table.takenAt),
    // The sweeper's prune: settled, oldest first.
    index('rate_limit_reservation_settled')
      .on(table.settledAt)
      .where(sql`${table.settledAt} IS NOT NULL`),
  ],
);

export type RateLimitPolicyRow = typeof rateLimitPolicy.$inferSelect;
export type RateLimitBucketRow = typeof rateLimitBucket.$inferSelect;
export type RateLimitReservationRow = typeof rateLimitReservation.$inferSelect;

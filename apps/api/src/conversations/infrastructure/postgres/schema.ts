import { sql } from 'drizzle-orm';
import {
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { tenant } from '../../../tenancy/infrastructure/postgres/schema.js';

/**
 * The unit a caller owns. Small on purpose: it does **not** contain its
 * messages. What it is doing is its runs' to say: `GET
 * /v1/conversations/{id}` reads the active run.
 */
export const conversation = pgTable(
  'conversation',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenant.id, { onDelete: 'cascade' }),
    externalId: text('external_id'),
    defaultModelId: text('default_model_id'),
    system: text('system'),
    metadata: jsonb('metadata').notNull().default(sql`'{}'::jsonb`),
    /**
     * The next message position to hand out.
     *
     * An allocator rather than `max(position) + 1`, because positions are
     * never renumbered — not even by `HistoryMode.Replace`, which abandons
     * rows rather than deleting them — and a max over abandoned rows would
     * start reusing positions the moment a tail was replaced.
     */
    nextPosition: integer('next_position').notNull().default(1),
    /**
     * The latest summarize or truncate marker. Everything before the message
     * it kept is out of the model's view, so a prompt build reads from there.
     * A hint, checked on read: with the marker or its kept message gone, the
     * read starts from the beginning.
     */
    compactionMarkerId: text('compaction_marker_id'),
    /** `ApprovalOverride`: which tools ask first in every run on it, whatever their definitions say. */
    approvals: jsonb('approvals'),
    /** Plugin names a message set: the runs its messages start opt into these in place of their definition's. Null: the definition's. */
    plugins: jsonb('plugins'),
    /** The last seq handed to a message sent to it (`conversation_inbox`). Bumped under the row lock, which is what puts sends in order. */
    inboxSeq: integer('inbox_seq').notNull().default(0),
    /** Its sent messages not yet delivered. Read with the row as a run starts on it, so the start takes them without asking. */
    inboxPending: integer('inbox_pending').notNull().default(0),
    /** Optimistic concurrency. Bumped on every write to this row. */
    version: integer('version').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .default(sql`now()`),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .default(sql`now()`),
  },
  (table) => [index('conversation_tenant_updated').on(table.tenantId, table.updatedAt)],
);

/**
 * A conversation's identity, written as it is created and kept forever: what
 * holds the caller's `external_id` unique, so it can't name a second one.
 */
export const conversationIdentity = pgTable(
  'conversation_identity',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenant.id, { onDelete: 'cascade' }),
    externalId: text('external_id'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .default(sql`now()`),
  },
  (table) => [
    uniqueIndex('conversation_identity_external')
      .on(table.tenantId, table.externalId)
      .where(sql`${table.externalId} IS NOT NULL`),
  ],
);

/**
 * One `UIMessage`, stored **verbatim** as jsonb.
 *
 * Verbatim is the load-bearing word. It is what preserves
 * `callProviderMetadata` across the round trip — Gemini's `thoughtSignature`,
 * Anthropic's cache breakpoints, OpenAI's Responses item ids — none of which
 * we understand and all of which the provider requires back unchanged. A
 * normalised message table would be a lossy re-encoding of a format whose
 * whole value is being lossless.
 *
 * `id` is the `UIMessage.id`, not a surrogate: the part log and the tool-call
 * table reference messages by it, and a second identity would be a second
 * thing that can disagree.
 */
export const message = pgTable(
  'message',
  {
    /** Unique within its conversation, not globally: a caller's message ids are its own to choose. */
    id: text('id').notNull(),
    conversationId: text('conversation_id')
      .notNull()
      .references(() => conversation.id, { onDelete: 'cascade' }),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenant.id, { onDelete: 'cascade' }),
    role: text('role').notNull(),
    /** The whole `UIMessage`. Never picked apart, never re-serialised. */
    payload: jsonb('payload').notNull(),
    /** Ordering within the conversation. Allocated, never recomputed. */
    position: integer('position').notNull(),
    /**
     * `ready` | `streaming` | `abandoned` | `cancelled`.
     *
     * `abandoned` is what makes a retry safe: a partial assistant message from
     * a failed attempt is marked rather than deleted, and every prompt built
     * afterwards skips it. This solves by construction what a heuristic would
     * otherwise have to guess — whether an empty assistant row is a shell in
     * flight or the debris of an attempt nobody finished.
     *
     * `cancelled` is a turn stopped part way: kept, and read by every prompt.
     */
    status: text('status').notNull().default('ready'),
    /**
     * Monotonic, and the guard on every update is `WHERE revision < $new`.
     *
     * The stream writer flushes a snapshot every couple of seconds as a crash
     * floor. A dying pod's last flush can land *after* a healthier one has
     * already written a later state, and without this that late write would
     * silently roll the message backwards.
     */
    revision: integer('revision').notNull().default(0),
    /** The frame attempt that produced it. Null for a message the caller supplied. */
    attemptId: text('attempt_id'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .default(sql`now()`),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .default(sql`now()`),
  },
  (table) => [
    primaryKey({ columns: [table.conversationId, table.id] }),
    uniqueIndex('message_conversation_position').on(table.conversationId, table.position),
    // What a prompt build reads: this conversation's live messages in order.
    index('message_conversation_live')
      .on(table.conversationId, table.position)
      .where(sql`${table.status} <> 'abandoned'`),
  ],
);

export type ConversationRow = typeof conversation.$inferSelect;
export type MessageRow = typeof message.$inferSelect;

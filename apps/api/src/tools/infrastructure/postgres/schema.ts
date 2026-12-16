import { sql } from 'drizzle-orm';
import { index, integer, jsonb, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';
import { conversation } from '../../../conversations/infrastructure/postgres/schema.js';
import { tenant } from '../../../tenancy/infrastructure/postgres/schema.js';

/**
 * The tool call ledger (`ToolCallLedger`): one row per tool call a model
 * asked for, written beside its `tool_call` interrupt.
 *
 * Keyed on a **surrogate** id with `UNIQUE (conversation_id, tool_call_id)`,
 * not on the provider's id. Provider tool-call ids are unique only within that
 * provider's namespace, so making one a primary key means a collision across
 * two tenants is a cross-tenant read rather than an error — which is the one
 * class of bug this table must not be able to have.
 *
 * Two parallel state machines on one row, and they answer different questions:
 * `status` is where the call is in its own life, and `handout_state` is
 * whether it is out with whoever runs it yet.
 */
export const toolCall = pgTable(
  'tool_call',
  {
    id: text('id').primaryKey(),
    conversationId: text('conversation_id')
      .notNull()
      .references(() => conversation.id, { onDelete: 'cascade' }),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenant.id, { onDelete: 'cascade' }),
    /** The provider's id — what a caller posts a result against. */
    toolCallId: text('tool_call_id').notNull(),
    /** The harness run, frame and interrupt behind this call. No foreign keys: those rows have their own lifecycle. */
    runId: text('run_id'),
    frameId: text('frame_id'),
    interruptId: text('interrupt_id'),
    toolName: text('tool_name').notNull(),
    /**
     * The model's **emission** order, which is what prompts sort on.
     *
     * Not the id: sorting on `toolCallId.localeCompare` is stable and puts
     * results in an order the calls were never in, which some providers
     * notice. Results may be posted 3, 1, 2 and still produce a byte-identical
     * prompt, because the prompt sorts on this.
     */
    ordinal: integer('ordinal').notNull(),
    input: jsonb('input').notNull(),

    /**
     * `input_streaming` | `input_available` while open, then the resolution:
     * `success` | `error` | `denied`, or `cancelled` with its run. `ToolCallStatus`.
     */
    status: text('status').notNull().default('input_streaming'),
    /** `waiting` | `ready` | `leased`: `ToolHandoutState`. */
    handoutState: text('handout_state').notNull().default('ready'),

    output: jsonb('output'),
    errorText: text('error_text'),
    /** For a denial — why the caller refused. Shown to the model. */
    denialReason: text('denial_reason'),

    /** When a call waiting out a retry may go again. */
    readyAt: timestamp('ready_at', { withTimezone: true }),
    leasedAt: timestamp('leased_at', { withTimezone: true }),
    /** The `tool.dispatch` step's reservation. Refunded in full if the call is denied, cancelled or superseded. */
    dispatchReservationId: text('dispatch_reservation_id'),
    /** Past this, a call still not leased becomes an error rather than waiting forever. */
    deadlineAt: timestamp('deadline_at', { withTimezone: true }),

    /**
     * What makes posting the same result twice idempotent.
     *
     * A replay whose key matches reads as `applied`; a *different* result for
     * a call that is already terminal reads as `ignored`, not as a conflict —
     * a retrying caller is the normal case and a 409 would make them think
     * there is something to do.
     */
    completionKey: text('completion_key'),
    resolvedBy: text('resolved_by'),

    requestedAt: timestamp('requested_at', { withTimezone: true })
      .notNull()
      .default(sql`now()`),
    completedAt: timestamp('completed_at', { withTimezone: true }),
  },
  (table) => [
    uniqueIndex('tool_call_conversation_call').on(table.conversationId, table.toolCallId),
    // Calls still owed: what a caller that crashed asks for, and what the
    // yield gate counts inside the reserving transaction.
    index('tool_call_outstanding')
      .on(table.conversationId)
      .where(sql`${table.status} IN ('input_streaming','input_available')`),
    // The audit query this table exists for: what did this tenant run, and when.
    index('tool_call_audit').on(table.tenantId, table.toolName, table.requestedAt),
    index('tool_call_frame').on(table.frameId, table.ordinal),
    index('tool_call_run')
      .on(table.runId)
      .where(sql`${table.runId} IS NOT NULL`),
  ],
);

export type ToolCallRow = typeof toolCall.$inferSelect;

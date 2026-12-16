import { Inject, Injectable } from '@nestjs/common';
import type { UIMessage } from '@junction/shared/v1';
import { and, asc, eq, gte, ne, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { UNIT_OF_WORK, type UnitOfWork } from '../../../database/unit-of-work.js';
import { ConversationId, NotFound, type AttemptId, type TenantId } from '../../../kernel/index.js';
import { MessageStatus } from '../../domain/status.js';
import type { StoredMessage } from '../../domain/history.js';
import {
  conversation,
  conversationIdentity,
  message,
  type ConversationRow,
  type MessageRow,
} from './schema.js';

export interface NewConversation {
  tenantId: TenantId;
  externalId: string | null;
  defaultModelId: string | null;
  system: string | null;
  metadata: Record<string, unknown>;
}

@Injectable()
export class ConversationRepository {
  constructor(@Inject(UNIT_OF_WORK) private readonly uow: UnitOfWork) {}

  /**
   * Creates a conversation, or returns the one this `externalId` already
   * names.
   *
   * Idempotent on purpose: a caller retrying a create should get their
   * conversation back rather than a second one. Without it, a network blip
   * during provisioning silently forks a customer's history.
   */
  async create(input: NewConversation): Promise<ConversationRow> {
    const id = ConversationId.create().value;

    // The identity first, in one transaction with the row: it is what holds
    // `externalId` unique.
    const row = await this.uow.run(async () => {
      const [identity] = await this.uow.queryable
        .insert(conversationIdentity)
        .values({ id, tenantId: input.tenantId.value, externalId: input.externalId })
        .onConflictDoNothing({
          target: [conversationIdentity.tenantId, conversationIdentity.externalId],
          // The unique index is partial, and Postgres only infers a partial
          // index as the arbiter when the conflict target repeats its predicate.
          where: sql`${conversationIdentity.externalId} IS NOT NULL`,
        })
        .returning({ id: conversationIdentity.id });
      if (!identity) return null;
      const [inserted] = await this.uow.queryable
        .insert(conversation)
        .values({
          id,
          tenantId: input.tenantId.value,
          externalId: input.externalId,
          defaultModelId: input.defaultModelId,
          system: input.system,
          metadata: input.metadata,
        })
        .returning();
      return inserted ?? null;
    });

    if (row) return row;

    // The conflict fired, which means `externalId` is set and somebody got
    // there first — including, quite possibly, this same caller a moment ago.
    const existing = input.externalId
      ? await this.byExternalId(input.tenantId, input.externalId)
      : null;
    if (!existing) throw new NotFound('conversation', input.externalId ?? id);
    return existing;
  }

  /**
   * Every read takes the tenant explicitly.
   *
   * Not because it is tidy, but because a run advanced from a wake has no
   * request to resolve an ambient tenant from — see `caller.ts`. The `AND
   * tenant_id = $2` is therefore the actual isolation boundary. No test
   * checks that every method here carries one.
   */
  async byId(tenantId: TenantId, id: ConversationId): Promise<ConversationRow | null> {
    const [row] = await this.uow.queryable
      .select()
      .from(conversation)
      .where(and(eq(conversation.id, id.value), eq(conversation.tenantId, tenantId.value)))
      .limit(1);
    return row ?? null;
  }

  async require(tenantId: TenantId, id: ConversationId): Promise<ConversationRow> {
    const found = await this.byId(tenantId, id);
    if (!found) throw new NotFound('conversation', id.value);
    return found;
  }

  /** The id `externalId` names. */
  async idForExternalId(tenantId: TenantId, externalId: string): Promise<string | null> {
    const [row] = await this.uow.queryable
      .select({ id: conversationIdentity.id })
      .from(conversationIdentity)
      .where(and(eq(conversationIdentity.tenantId, tenantId.value), eq(conversationIdentity.externalId, externalId)))
      .limit(1);
    return row?.id ?? null;
  }

  async byExternalId(tenantId: TenantId, externalId: string): Promise<ConversationRow | null> {
    const id = await this.idForExternalId(tenantId, externalId);
    return id ? this.byId(tenantId, ConversationId.from(id)) : null;
  }

  /**
   * Appends messages, allocating positions from the conversation's own
   * counter.
   *
   * The allocator is bumped in the same statement that reads it, so two
   * concurrent appends cannot be handed the same position. `max(position) + 1`
   * would look equivalent and is not: positions are never renumbered, not even
   * by a replace, so a max over abandoned rows starts reusing them.
   */
  async appendMessages(
    tenantId: TenantId,
    conversationId: ConversationId,
    messages: readonly UIMessage[],
    attemptId: AttemptId | null = null,
    status: MessageStatus = MessageStatus.Ready,
  ): Promise<MessageRow[]> {
    if (messages.length === 0) return [];

    const [allocated] = await this.uow.queryable
      .update(conversation)
      .set({
        nextPosition: sql`${conversation.nextPosition} + ${messages.length}`,
        updatedAt: sql`now()`,
      })
      .where(eq(conversation.id, conversationId.value))
      .returning({ nextPosition: conversation.nextPosition });

    if (!allocated) throw new NotFound('conversation', conversationId.value);
    // `returning` gives the value *after* the update, so the block this call
    // owns ends there and starts `messages.length` earlier.
    const firstPosition = allocated.nextPosition - messages.length;

    return this.uow.queryable
      .insert(message)
      .values(
        messages.map((payload, index) => ({
          id: payload.id,
          conversationId: conversationId.value,
          tenantId: tenantId.value,
          role: payload.role,
          // Verbatim. The whole reason provider metadata survives.
          payload: payload as unknown as Record<string, unknown>,
          position: firstPosition + index,
          status,
          ...(attemptId ? { attemptId: attemptId.value } : {}),
        })),
      )
      .returning();
  }

  /** Ids and positions only — what `reconcile` needs and nothing more. */
  async storedMessageIndex(conversationId: ConversationId): Promise<StoredMessage[]> {
    return this.uow.queryable
      .select({ id: message.id, position: message.position })
      .from(message)
      .where(
        and(
          eq(message.conversationId, conversationId.value),
          ne(message.status, MessageStatus.Abandoned),
        ),
      )
      .orderBy(asc(message.position));
  }

  /** The live history, in order, as stored. */
  async messagesFor(conversationId: ConversationId): Promise<UIMessage[]> {
    const rows = await this.uow.queryable
      .select()
      .from(message)
      .where(
        and(
          eq(message.conversationId, conversationId.value),
          ne(message.status, MessageStatus.Abandoned),
        ),
      )
      .orderBy(asc(message.position));

    return rows.map((row) => row.payload as UIMessage);
  }

  /**
   * The live history from the message the conversation's latest compaction
   * marker kept, in order. All of it when there is no marker, or when the
   * marker or the message it kept has since been abandoned.
   */
  async messagesFromCompaction(conversationId: ConversationId): Promise<UIMessage[]> {
    const marker = alias(message, 'marker');
    const kept = alias(message, 'kept');
    const from = this.uow.queryable
      .select({ position: kept.position })
      .from(conversation)
      .innerJoin(
        marker,
        and(
          eq(marker.conversationId, conversation.id),
          eq(marker.id, conversation.compactionMarkerId),
          ne(marker.status, MessageStatus.Abandoned),
        ),
      )
      .innerJoin(
        kept,
        and(
          eq(kept.conversationId, conversation.id),
          eq(kept.id, sql`${marker.payload}->'metadata'->'compaction'->>'keptFromId'`),
          ne(kept.status, MessageStatus.Abandoned),
        ),
      )
      .where(eq(conversation.id, conversationId.value));

    const rows = await this.uow.queryable
      .select({ payload: message.payload })
      .from(message)
      .where(
        and(
          eq(message.conversationId, conversationId.value),
          ne(message.status, MessageStatus.Abandoned),
          gte(message.position, sql`COALESCE((${from}), 0)`),
        ),
      )
      .orderBy(asc(message.position));

    return rows.map((row) => row.payload as UIMessage);
  }

  async setCompactionMarker(conversationId: ConversationId, markerId: string): Promise<void> {
    await this.uow.queryable
      .update(conversation)
      .set({ compactionMarkerId: markerId, updatedAt: sql`now()` })
      .where(eq(conversation.id, conversationId.value));
  }

  /**
   * Writes a snapshot of the message a step is building.
   *
   * Guarded `WHERE revision < $new`, which is what makes a late flush from a
   * dying pod a no-op rather than a rollback: its write lands after a
   * healthier pod has already recorded a later state, and without the guard it
   * would silently undo it. The message's position when written, else null.
   */
  async snapshotMessage(
    conversationId: string,
    messageId: string,
    payload: UIMessage,
    revision: number,
    status: MessageStatus,
  ): Promise<number | null> {
    const rows = await this.uow.queryable
      .update(message)
      .set({
        payload: payload as unknown as Record<string, unknown>,
        revision,
        status,
        updatedAt: sql`now()`,
      })
      .where(and(eq(message.conversationId, conversationId), eq(message.id, messageId), sql`${message.revision} < ${revision}`))
      .returning({ position: message.position });
    return rows[0]?.position ?? null;
  }

  /** Marks a partial as debris. Every later prompt skips it. */
  async abandonMessage(conversationId: string, messageId: string): Promise<void> {
    await this.uow.queryable
      .update(message)
      .set({ status: MessageStatus.Abandoned, updatedAt: sql`now()` })
      .where(and(eq(message.conversationId, conversationId), eq(message.id, messageId)));
  }

  /**
   * `HistoryMode.Replace` — abandon everything, keep the positions.
   *
   * Rows are marked rather than deleted, and the allocator is left alone, so
   * nothing that references a message by id is left pointing at nothing.
   */
  async abandonAll(conversationId: ConversationId): Promise<number> {
    const rows = await this.uow.queryable
      .update(message)
      .set({ status: MessageStatus.Abandoned, updatedAt: sql`now()` })
      .where(
        and(
          eq(message.conversationId, conversationId.value),
          ne(message.status, MessageStatus.Abandoned),
        ),
      )
      .returning({ id: message.id });
    return rows.length;
  }
}

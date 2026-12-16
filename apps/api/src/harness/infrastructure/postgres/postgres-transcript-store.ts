import { Inject, Injectable } from '@nestjs/common';
import type { ApprovalOverride, UIMessage } from '@junction/shared/v1';
import { isToolUIPart } from 'ai';
import { and, asc, eq, like, lte, ne, sql } from 'drizzle-orm';
import { ConversationRepository } from '../../../conversations/infrastructure/postgres/conversation.repository.js';
import { MessageStatus } from '../../../conversations/domain/status.js';
import { conversation, message } from '../../../conversations/infrastructure/postgres/schema.js';
import { UNIT_OF_WORK, type UnitOfWork } from '../../../database/unit-of-work.js';
import { ConversationId, NotFound, AttemptId, TenantId } from '../../../kernel/index.js';
import type { ConversationSummary, TranscriptStore } from '../../application/ports.js';
import { applyOutcome } from '../memory/memory-transcript-store.js';
import { isCut } from '../../domain/compaction.js';
import { settleUnanswered } from '../../domain/turn-message.js';

const SNAPSHOT_STATUS = { streaming: MessageStatus.Streaming, ready: MessageStatus.Ready, cancelled: MessageStatus.Cancelled } as const;

/**
 * The transcript on the existing `conversation` and `message` tables.
 *
 * Nothing here invents a second shape: a tool outcome is written into the
 * stored `UIMessage`'s own tool part, so what `convertToModelMessages` reads
 * and what a client renders are one row.
 */
@Injectable()
export class PostgresTranscriptStore implements TranscriptStore {
  constructor(
    private readonly conversations: ConversationRepository,
    @Inject(UNIT_OF_WORK) private readonly uow: UnitOfWork,
  ) {}

  async createConversation(input: {
    tenantId: string;
    conversationId?: string;
    system?: string | null;
    defaultModelId?: string | null;
    metadata?: Record<string, unknown>;
    externalId?: string | null;
  }): Promise<{ id: string; created: boolean }> {
    if (input.conversationId) {
      const existing = await this.conversations.byId(TenantId.from(input.tenantId), ConversationId.from(input.conversationId));
      if (existing) return { id: existing.id, created: false };
    }
    if (input.externalId) {
      const named = await this.conversations.idForExternalId(TenantId.from(input.tenantId), input.externalId);
      if (named) return { id: named, created: false };
    }
    // With an `externalId` this is find-or-create: the repository returns the conversation it already names.
    const row = await this.conversations.create({
      tenantId: TenantId.from(input.tenantId),
      externalId: input.externalId ?? null,
      defaultModelId: input.defaultModelId ?? null,
      system: input.system ?? null,
      metadata: input.metadata ?? {},
    });
    return { id: row.id, created: true };
  }

  async conversationExists(tenantId: string, conversationId: string): Promise<boolean> {
    return (await this.conversations.byId(TenantId.from(tenantId), ConversationId.from(conversationId))) !== null;
  }

  async conversationApprovals(tenantId: string, conversationId: string): Promise<ApprovalOverride | null | undefined> {
    const row = await this.conversations.byId(TenantId.from(tenantId), ConversationId.from(conversationId));
    if (!row) return undefined;
    return (row.approvals as ApprovalOverride | null) ?? null;
  }

  async conversationForRun(tenantId: string, conversationId: string) {
    const row = await this.conversations.byId(TenantId.from(tenantId), ConversationId.from(conversationId));
    if (!row) return undefined;
    return {
      approvals: (row.approvals as ApprovalOverride | null) ?? null,
      plugins: (row.plugins as string[] | null) ?? null,
      inboxSeq: row.inboxSeq,
      inboxPending: row.inboxPending,
    };
  }

  async setConversationPlugins(tenantId: string, conversationId: string, plugins: string[] | null): Promise<boolean> {
    const rows = await this.uow.queryable
      .update(conversation)
      .set({ plugins, updatedAt: sql`now()` })
      .where(and(eq(conversation.id, conversationId), eq(conversation.tenantId, tenantId)))
      .returning({ id: conversation.id });
    return rows.length > 0;
  }

  async setConversationApprovals(tenantId: string, conversationId: string, override: ApprovalOverride | null): Promise<boolean> {
    const rows = await this.uow.queryable
      .update(conversation)
      .set({ approvals: override, updatedAt: sql`now()` })
      .where(and(eq(conversation.id, conversationId), eq(conversation.tenantId, tenantId)))
      .returning({ id: conversation.id });
    return rows.length > 0;
  }

  async conversationIdFor(tenantId: string, externalId: string): Promise<string | null> {
    return this.conversations.idForExternalId(TenantId.from(tenantId), externalId);
  }

  async getConversation(tenantId: string, conversationId: string): Promise<ConversationSummary | null> {
    const row = await this.conversations.byId(TenantId.from(tenantId), ConversationId.from(conversationId));
    if (!row) return null;
    return {
      id: row.id,
      externalId: row.externalId,
      system: row.system,
      defaultModelId: row.defaultModelId,
      metadata: (row.metadata as Record<string, unknown>) ?? {},
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  async messages(conversationId: string): Promise<UIMessage[]> {
    return this.conversations.messagesFor(ConversationId.from(conversationId));
  }

  async modelMessages(conversationId: string): Promise<UIMessage[]> {
    return this.conversations.messagesFromCompaction(ConversationId.from(conversationId));
  }

  async appendMessages(tenantId: string, conversationId: string, messages: UIMessage[], attemptId: string | null = null): Promise<number> {
    const stored = await this.conversations.storedMessageIndex(ConversationId.from(conversationId));
    const known = new Set(stored.map((entry) => entry.id));
    const fresh = messages.filter((candidate) => !known.has(candidate.id));
    const rows = await this.conversations.appendMessages(
      TenantId.from(tenantId),
      ConversationId.from(conversationId),
      fresh,
      attemptId ? AttemptId.from(attemptId) : null,
    );
    // Written after the marker, so a reader never finds one that isn't there yet.
    const cut = fresh.findLast(isCut);
    if (cut) await this.conversations.setCompactionMarker(ConversationId.from(conversationId), cut.id);
    const last = rows[rows.length - 1];
    if (last) return last.position;
    return stored[stored.length - 1]?.position ?? 0;
  }

  async snapshotAssistant(
    tenantId: string,
    conversationId: string,
    assistant: UIMessage,
    revision: number,
    status: 'streaming' | 'ready' | 'cancelled',
    attemptId: string | null,
  ): Promise<number> {
    const stored = SNAPSHOT_STATUS[status];
    const written = await this.conversations.snapshotMessage(conversationId, assistant.id, assistant, revision, stored);
    if (written !== null) return written;
    const [exists] = await this.uow.queryable
      .select({ position: message.position })
      .from(message)
      .where(and(eq(message.conversationId, conversationId), eq(message.id, assistant.id)))
      .limit(1);
    if (exists) return exists.position;
    const [row] = await this.conversations.appendMessages(
      TenantId.from(tenantId),
      ConversationId.from(conversationId),
      [assistant],
      attemptId ? AttemptId.from(attemptId) : null,
      stored,
    );
    if (!row) throw new NotFound('message', assistant.id);
    return row.position;
  }

  async message(conversationId: string, messageId: string) {
    const [row] = await this.uow.queryable
      .select({ payload: message.payload, status: message.status })
      .from(message)
      .where(and(eq(message.conversationId, conversationId), eq(message.id, messageId)))
      .limit(1);
    return row ? { message: row.payload as UIMessage, status: row.status } : null;
  }

  async abandonMessage(conversationId: string, messageId: string): Promise<void> {
    await this.conversations.abandonMessage(conversationId, messageId);
  }

  async abandonStreaming(conversationId: string, idPrefix: string): Promise<void> {
    await this.uow.queryable
      .update(message)
      .set({ status: MessageStatus.Abandoned, updatedAt: sql`now()` })
      .where(and(eq(message.conversationId, conversationId), like(message.id, `${idPrefix.replace(/[\\%_]/g, '\\$&')}%`), eq(message.status, MessageStatus.Streaming)));
  }

  async settleTurn(conversationId: string, messageId: string, errorText: string): Promise<void> {
    await this.uow.run(async () => {
      const [row] = await this.uow.queryable
        .select({ payload: message.payload, status: message.status, revision: message.revision })
        .from(message)
        .where(and(eq(message.conversationId, conversationId), eq(message.id, messageId)))
        .for('update')
        .limit(1);
      if (!row || row.status === MessageStatus.Abandoned) return;
      const settled = settleUnanswered(row.payload as UIMessage, errorText);
      const streaming = row.status === MessageStatus.Streaming;
      if (!settled && !streaming) return;
      await this.uow.queryable
        .update(message)
        .set({
          ...(settled ? { payload: settled as unknown as Record<string, unknown> } : {}),
          ...(streaming ? { status: MessageStatus.Cancelled } : {}),
          revision: row.revision + 1,
          updatedAt: sql`now()`,
        })
        .where(and(eq(message.conversationId, conversationId), eq(message.id, messageId)));
    });
  }

  async applyToolOutcome(
    conversationId: string,
    toolCallId: string,
    outcome:
      | { state: 'output-available'; output: unknown }
      | { state: 'output-error'; errorText: string }
      | { state: 'output-denied'; reason?: string },
  ): Promise<boolean> {
    return this.uow.run(async () => {
      const [row] = await this.uow.queryable
        .select({ id: message.id, payload: message.payload, revision: message.revision })
        .from(message)
        .where(
          and(
            eq(message.conversationId, conversationId),
            eq(message.role, 'assistant'),
            ne(message.status, MessageStatus.Abandoned),
            sql`EXISTS (SELECT 1 FROM jsonb_array_elements(${message.payload}->'parts') p WHERE p->>'toolCallId' = ${toolCallId})`,
          ),
        )
        .for('update')
        .limit(1);
      if (!row) return false;

      const stored = row.payload as UIMessage;
      const part = stored.parts.find((candidate) => isToolUIPart(candidate) && candidate.toolCallId === toolCallId) as Record<string, unknown> | undefined;
      if (!part) return false;
      applyOutcome(part, outcome);

      await this.uow.queryable
        .update(message)
        .set({ payload: stored as unknown as Record<string, unknown>, revision: row.revision + 1, updatedAt: sql`now()` })
        .where(and(eq(message.conversationId, conversationId), eq(message.id, row.id)));
      return true;
    });
  }

  async fork(tenantId: string, conversationId: string, upToPosition: number): Promise<string> {
    const source = await this.conversations.byId(TenantId.from(tenantId), ConversationId.from(conversationId));
    if (!source) throw new NotFound('conversation', conversationId);
    const created = await this.conversations.create({
      tenantId: TenantId.from(tenantId),
      externalId: null,
      defaultModelId: source.defaultModelId,
      system: source.system,
      metadata: { ...(source.metadata as Record<string, unknown>), forkedFrom: conversationId, forkedAt: upToPosition },
    });
    const rows = await this.uow.queryable
      .select({ payload: message.payload })
      .from(message)
      .where(
        and(
          eq(message.conversationId, conversationId),
          ne(message.status, MessageStatus.Abandoned),
          lte(message.position, upToPosition),
        ),
      )
      .orderBy(asc(message.position));
    // New ids: the originals still belong to the source conversation and the
    // message table keys on `UIMessage.id`.
    const copies = rows.map((row) => ({ ...(row.payload as UIMessage), id: `msg_${crypto.randomUUID().replaceAll('-', '').slice(0, 24)}` }));
    await this.conversations.appendMessages(TenantId.from(tenantId), ConversationId.from(created.id), copies);
    return created.id;
  }
}

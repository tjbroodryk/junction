import { Inject, Injectable } from '@nestjs/common';
import type { UIMessage } from '@junction/shared/v1';
import { and, asc, eq, isNull, lte, max, sql } from 'drizzle-orm';
import { conversation } from '../../../conversations/infrastructure/postgres/schema.js';
import { UNIT_OF_WORK, type UnitOfWork } from '../../../database/unit-of-work.js';
import type { ConversationInbox, InboxMessage, InboxMode } from '../../application/ports.js';
import { conversationInbox } from './schema.js';

type InboxRow = typeof conversationInbox.$inferSelect;

interface NewInboxMessage {
  id: string;
  tenantId: string;
  conversationId: string;
  mode: InboxMode;
  key: string;
  message: UIMessage;
  fromRunId: string | null;
}

/**
 * The inbox on `conversation_inbox`, with its seq and its count of what is
 * waiting on the conversation row. The counters are bumped without touching
 * `updated_at`, which is indexed: a send is not a change to the
 * conversation's record.
 */
@Injectable()
export class PostgresConversationInbox implements ConversationInbox {
  constructor(@Inject(UNIT_OF_WORK) private readonly uow: UnitOfWork) {}

  private get db() {
    return this.uow.queryable;
  }

  async add(input: NewInboxMessage): Promise<{ message: InboxMessage; created: boolean } | null> {
    return this.uow.run(async () => {
      // Counted waiting up front, and taken back on a repeat: the repeat is rare.
      const [counter] = await this.db
        .update(conversation)
        .set({ inboxSeq: sql`${conversation.inboxSeq} + 1`, inboxPending: sql`${conversation.inboxPending} + 1`, version: sql`${conversation.version} + 1` })
        .where(and(eq(conversation.id, input.conversationId), eq(conversation.tenantId, input.tenantId)))
        .returning({ seq: conversation.inboxSeq });
      if (!counter) return null;
      const [row] = await this.db
        .insert(conversationInbox)
        .values({ ...input, message: input.message as unknown as Record<string, unknown>, seq: counter.seq })
        .onConflictDoNothing({ target: [conversationInbox.conversationId, conversationInbox.key] })
        .returning();
      if (row) return { message: toMessage(row), created: true };
      await this.uncount(input.conversationId, 1);
      const [existing] = await this.db
        .select()
        .from(conversationInbox)
        .where(and(eq(conversationInbox.conversationId, input.conversationId), eq(conversationInbox.key, input.key)));
      if (!existing) throw new Error(`inbox message ${input.key} on ${input.conversationId} conflicted and cannot be found`);
      return { message: toMessage(existing), created: false };
    });
  }

  async lockPending(conversationId: string): Promise<number> {
    const [row] = await this.db
      .select({ pending: conversation.inboxPending })
      .from(conversation)
      .where(eq(conversation.id, conversationId))
      .for('update');
    if (!row || row.pending === 0) return 0;
    const [highest] = await this.db
      .select({ seq: max(conversationInbox.seq) })
      .from(conversationInbox)
      .where(and(eq(conversationInbox.conversationId, conversationId), isNull(conversationInbox.deliveredAt)));
    return highest?.seq ?? 0;
  }

  async pending(conversationId: string): Promise<InboxMessage[]> {
    const rows = await this.db
      .select()
      .from(conversationInbox)
      .where(and(eq(conversationInbox.conversationId, conversationId), isNull(conversationInbox.deliveredAt)))
      .orderBy(asc(conversationInbox.seq));
    return rows.map(toMessage);
  }

  async claim(conversationId: string, frameId: string, upToSeq: number, all: boolean): Promise<InboxMessage[]> {
    return this.uow.run(async () => {
      const before = await this.db
        .select()
        .from(conversationInbox)
        .where(and(eq(conversationInbox.conversationId, conversationId), eq(conversationInbox.deliveredFrameId, frameId)));
      const claimed = await this.db
        .update(conversationInbox)
        .set({ deliveredAt: sql`now()`, deliveredFrameId: frameId })
        .where(
          and(
            eq(conversationInbox.conversationId, conversationId),
            lte(conversationInbox.seq, upToSeq),
            isNull(conversationInbox.deliveredAt),
            all ? undefined : eq(conversationInbox.mode, 'steer'),
          ),
        )
        .returning();
      if (claimed.length > 0) await this.uncount(conversationId, claimed.length);
      return [...before, ...claimed].sort((a, b) => a.seq - b.seq).map(toMessage);
    });
  }

  async remove(conversationId: string, id: string): Promise<'removed' | 'delivered' | null> {
    return this.uow.run(async () => {
      const removed = await this.db
        .delete(conversationInbox)
        .where(and(eq(conversationInbox.conversationId, conversationId), eq(conversationInbox.id, id), isNull(conversationInbox.deliveredAt)))
        .returning({ id: conversationInbox.id });
      if (removed.length > 0) {
        await this.uncount(conversationId, 1);
        return 'removed';
      }
      const [found] = await this.db
        .select({ id: conversationInbox.id })
        .from(conversationInbox)
        .where(and(eq(conversationInbox.conversationId, conversationId), eq(conversationInbox.id, id)));
      return found ? 'delivered' : null;
    });
  }

  async drop(conversationId: string): Promise<number> {
    return this.uow.run(async () => {
      const dropped = await this.db
        .delete(conversationInbox)
        .where(and(eq(conversationInbox.conversationId, conversationId), isNull(conversationInbox.deliveredAt)))
        .returning({ id: conversationInbox.id });
      if (dropped.length > 0) await this.uncount(conversationId, dropped.length);
      return dropped.length;
    });
  }

  private async uncount(conversationId: string, n: number): Promise<void> {
    await this.db
      .update(conversation)
      .set({ inboxPending: sql`GREATEST(${conversation.inboxPending} - ${n}, 0)`, version: sql`${conversation.version} + 1` })
      .where(eq(conversation.id, conversationId));
  }
}

function toMessage(row: InboxRow): InboxMessage {
  return {
    id: row.id,
    tenantId: row.tenantId,
    conversationId: row.conversationId,
    seq: row.seq,
    mode: row.mode as InboxMode,
    key: row.key,
    message: row.message as unknown as UIMessage,
    fromRunId: row.fromRunId,
    deliveredAt: row.deliveredAt,
    deliveredFrameId: row.deliveredFrameId,
    createdAt: row.createdAt,
  };
}

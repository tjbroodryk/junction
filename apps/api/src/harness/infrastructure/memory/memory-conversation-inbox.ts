import type { UIMessage } from '@junction/shared/v1';
import type { ConversationInbox, InboxMessage, InboxMode } from '../../application/ports.js';
import type { MemoryTranscriptStore } from './memory-transcript-store.js';

/** The inbox in memory, with its counters on the transcript's conversations as Postgres keeps them on the row. */
export class MemoryConversationInbox implements ConversationInbox {
  private readonly messages = new Map<string, InboxMessage>();

  constructor(
    private readonly transcript: MemoryTranscriptStore,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async add(input: {
    id: string;
    tenantId: string;
    conversationId: string;
    mode: InboxMode;
    key: string;
    message: UIMessage;
    fromRunId: string | null;
  }): Promise<{ message: InboxMessage; created: boolean } | null> {
    const conversation = this.transcript.conversations.get(input.conversationId);
    if (conversation?.tenantId !== input.tenantId) return null;
    const existing = this.of(input.conversationId).find((message) => message.key === input.key);
    if (existing) return { message: structuredClone(existing), created: false };
    conversation.inboxSeq = (conversation.inboxSeq ?? 0) + 1;
    conversation.inboxPending = (conversation.inboxPending ?? 0) + 1;
    const message: InboxMessage = { ...structuredClone(input), seq: conversation.inboxSeq, deliveredAt: null, deliveredFrameId: null, createdAt: this.now() };
    this.messages.set(message.id, message);
    return { message: structuredClone(message), created: true };
  }

  async lockPending(conversationId: string): Promise<number> {
    return Math.max(0, ...this.waiting(conversationId).map((message) => message.seq));
  }

  async pending(conversationId: string): Promise<InboxMessage[]> {
    return this.waiting(conversationId).map((message) => structuredClone(message));
  }

  async claim(conversationId: string, frameId: string, upToSeq: number, all: boolean): Promise<InboxMessage[]> {
    let claimed = 0;
    for (const message of this.waiting(conversationId)) {
      if (message.seq > upToSeq || (!all && message.mode !== 'steer')) continue;
      message.deliveredAt = this.now();
      message.deliveredFrameId = frameId;
      claimed += 1;
    }
    this.uncount(conversationId, claimed);
    return this.of(conversationId)
      .filter((message) => message.deliveredFrameId === frameId)
      .map((message) => structuredClone(message));
  }

  async remove(conversationId: string, id: string): Promise<'removed' | 'delivered' | null> {
    const message = this.messages.get(id);
    if (message?.conversationId !== conversationId) return null;
    if (message.deliveredAt) return 'delivered';
    this.messages.delete(id);
    this.uncount(conversationId, 1);
    return 'removed';
  }

  async drop(conversationId: string): Promise<number> {
    const waiting = this.waiting(conversationId);
    for (const message of waiting) this.messages.delete(message.id);
    this.uncount(conversationId, waiting.length);
    return waiting.length;
  }

  private of(conversationId: string): InboxMessage[] {
    return [...this.messages.values()].filter((message) => message.conversationId === conversationId).sort((a, b) => a.seq - b.seq);
  }

  private waiting(conversationId: string): InboxMessage[] {
    return this.of(conversationId).filter((message) => message.deliveredAt === null);
  }

  private uncount(conversationId: string, n: number): void {
    const conversation = this.transcript.conversations.get(conversationId);
    if (conversation) conversation.inboxPending = Math.max(0, (conversation.inboxPending ?? 0) - n);
  }
}

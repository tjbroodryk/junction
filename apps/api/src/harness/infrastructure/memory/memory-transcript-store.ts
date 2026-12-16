import type { ApprovalOverride, UIMessage } from '@junction/shared/v1';
import { isToolUIPart } from 'ai';
import { ConversationId } from '../../../kernel/index.js';
import type { ConversationSummary, TranscriptStore } from '../../application/ports.js';
import { isCut, markerOf } from '../../domain/compaction.js';
import { settleUnanswered } from '../../domain/turn-message.js';

interface Stored {
  message: UIMessage;
  position: number;
  status: 'ready' | 'streaming' | 'abandoned' | 'cancelled';
  revision: number;
  attemptId: string | null;
}

/** The transcript in memory. Same rules as the Postgres one: verbatim, append-only, abandon rather than delete. */
export class MemoryTranscriptStore implements TranscriptStore {
  readonly conversations = new Map<
    string,
    {
      tenantId: string;
      system: string | null;
      messages: Stored[];
      compactionMarkerId?: string;
      approvals?: ApprovalOverride | null;
      plugins?: string[] | null;
      inboxSeq?: number;
      inboxPending?: number;
    }
  >();

  private readonly byExternalId = new Map<string, string>();

  async createConversation(input: {
    tenantId: string;
    conversationId?: string;
    system?: string | null;
    externalId?: string | null;
  }): Promise<{ id: string; created: boolean }> {
    const external = input.externalId ? this.byExternalId.get(`${input.tenantId}/${input.externalId}`) : undefined;
    if (external) return { id: external, created: false };
    const id = input.conversationId ?? ConversationId.create().value;
    if (this.conversations.has(id)) return { id, created: false };
    this.conversations.set(id, { tenantId: input.tenantId, system: input.system ?? null, messages: [] });
    if (input.externalId) this.byExternalId.set(`${input.tenantId}/${input.externalId}`, id);
    return { id, created: true };
  }

  async conversationExists(tenantId: string, conversationId: string): Promise<boolean> {
    return this.conversations.get(conversationId)?.tenantId === tenantId;
  }

  async conversationApprovals(tenantId: string, conversationId: string): Promise<ApprovalOverride | null | undefined> {
    const found = this.conversations.get(conversationId);
    if (found?.tenantId !== tenantId) return undefined;
    return found.approvals ?? null;
  }

  async conversationForRun(tenantId: string, conversationId: string) {
    const found = this.conversations.get(conversationId);
    if (found?.tenantId !== tenantId) return undefined;
    return { approvals: found.approvals ?? null, plugins: found.plugins ?? null, inboxSeq: found.inboxSeq ?? 0, inboxPending: found.inboxPending ?? 0 };
  }

  async setConversationPlugins(tenantId: string, conversationId: string, plugins: string[] | null): Promise<boolean> {
    const found = this.conversations.get(conversationId);
    if (found?.tenantId !== tenantId) return false;
    found.plugins = plugins;
    return true;
  }

  async setConversationApprovals(tenantId: string, conversationId: string, override: ApprovalOverride | null): Promise<boolean> {
    const found = this.conversations.get(conversationId);
    if (found?.tenantId !== tenantId) return false;
    found.approvals = override;
    return true;
  }

  async conversationIdFor(tenantId: string, externalId: string): Promise<string | null> {
    return this.byExternalId.get(`${tenantId}/${externalId}`) ?? null;
  }

  async getConversation(tenantId: string, conversationId: string): Promise<ConversationSummary | null> {
    const found = this.conversations.get(conversationId);
    if (!found || found.tenantId !== tenantId) return null;
    const now = new Date();
    return { id: conversationId, externalId: null, system: found.system, defaultModelId: null, metadata: {}, createdAt: now, updatedAt: now };
  }

  async messages(conversationId: string): Promise<UIMessage[]> {
    return (this.conversations.get(conversationId)?.messages ?? [])
      .filter((entry) => entry.status !== 'abandoned')
      .sort((a, b) => a.position - b.position)
      .map((entry) => structuredClone(entry.message));
  }

  async modelMessages(conversationId: string): Promise<UIMessage[]> {
    const conversation = this.conversations.get(conversationId);
    const live = (conversation?.messages ?? []).filter((entry) => entry.status !== 'abandoned');
    const marker = live.find((entry) => entry.message.id === conversation?.compactionMarkerId);
    const keptFromId = marker ? markerOf(marker.message)?.keptFromId : undefined;
    const from = live.find((entry) => entry.message.id === keptFromId)?.position ?? 0;
    return live
      .filter((entry) => entry.position >= from)
      .sort((a, b) => a.position - b.position)
      .map((entry) => structuredClone(entry.message));
  }

  async appendMessages(
    _tenantId: string,
    conversationId: string,
    messages: UIMessage[],
    attemptId: string | null = null,
  ): Promise<number> {
    const conversation = this.require(conversationId);
    let position = conversation.messages.length;
    for (const message of messages) {
      if (conversation.messages.some((entry) => entry.message.id === message.id)) continue;
      position += 1;
      conversation.messages.push({
        message: structuredClone(message),
        position,
        status: 'ready',
        revision: 0,
        attemptId,
      });
      if (isCut(message)) conversation.compactionMarkerId = message.id;
    }
    return position;
  }

  async snapshotAssistant(
    _tenantId: string,
    conversationId: string,
    message: UIMessage,
    revision: number,
    status: 'streaming' | 'ready' | 'cancelled',
    attemptId: string | null,
  ): Promise<number> {
    const conversation = this.require(conversationId);
    const existing = conversation.messages.find((entry) => entry.message.id === message.id);
    if (existing) {
      if (existing.revision >= revision) return existing.position;
      existing.message = structuredClone(message);
      existing.revision = revision;
      existing.status = status;
      return existing.position;
    }
    const position = conversation.messages.length + 1;
    conversation.messages.push({
      message: structuredClone(message),
      position,
      status,
      revision,
      attemptId,
    });
    return position;
  }

  async message(conversationId: string, messageId: string) {
    const entry = this.conversations.get(conversationId)?.messages.find((m) => m.message.id === messageId);
    return entry ? { message: structuredClone(entry.message), status: entry.status } : null;
  }

  async abandonMessage(conversationId: string, messageId: string): Promise<void> {
    const entry = this.conversations.get(conversationId)?.messages.find((m) => m.message.id === messageId);
    if (entry) entry.status = 'abandoned';
  }

  async abandonStreaming(conversationId: string, idPrefix: string): Promise<void> {
    for (const entry of this.conversations.get(conversationId)?.messages ?? []) {
      if (entry.status === 'streaming' && entry.message.id.startsWith(idPrefix)) entry.status = 'abandoned';
    }
  }

  async settleTurn(conversationId: string, messageId: string, errorText: string): Promise<void> {
    const entry = this.conversations.get(conversationId)?.messages.find((m) => m.message.id === messageId);
    if (!entry || entry.status === 'abandoned') return;
    const settled = settleUnanswered(entry.message, errorText);
    if (!settled && entry.status !== 'streaming') return;
    if (settled) entry.message = settled;
    if (entry.status === 'streaming') entry.status = 'cancelled';
    entry.revision += 1;
  }

  async applyToolOutcome(
    conversationId: string,
    toolCallId: string,
    outcome:
      | { state: 'output-available'; output: unknown }
      | { state: 'output-error'; errorText: string }
      | { state: 'output-denied'; reason?: string },
  ): Promise<boolean> {
    const conversation = this.require(conversationId);
    for (const entry of conversation.messages) {
      if (entry.message.role !== 'assistant') continue;
      const part = entry.message.parts.find((candidate) => isToolUIPart(candidate) && candidate.toolCallId === toolCallId) as Record<string, unknown> | undefined;
      if (!part) continue;
      applyOutcome(part, outcome);
      entry.revision += 1;
      return true;
    }
    return false;
  }

  async fork(tenantId: string, conversationId: string, upToPosition: number): Promise<string> {
    const source = this.require(conversationId);
    const id = ConversationId.create().value;
    this.conversations.set(id, {
      tenantId,
      system: source.system,
      messages: source.messages
        .filter((entry) => entry.position <= upToPosition && entry.status !== 'abandoned')
        .map((entry) => ({ ...entry, message: structuredClone(entry.message) })),
    });
    return id;
  }

  private require(conversationId: string) {
    const conversation = this.conversations.get(conversationId);
    if (!conversation) throw new Error(`conversation ${conversationId} does not exist`);
    return conversation;
  }
}

/**
 * Writes an outcome into a stored tool part, in the SDK's own vocabulary.
 *
 * Shared by both transcript stores so the stored message and the one a client
 * builds from the stream cannot disagree about what a finished tool looks like.
 */
export function applyOutcome(
  part: Record<string, unknown>,
  outcome:
    | { state: 'output-available'; output: unknown }
    | { state: 'output-error'; errorText: string }
    | { state: 'output-denied'; reason?: string },
): void {
  part.state = outcome.state;
  delete part.output;
  delete part.errorText;
  if (outcome.state === 'output-available') part.output = outcome.output;
  if (outcome.state === 'output-error') part.errorText = outcome.errorText;
  if (outcome.state === 'output-denied' && outcome.reason) {
    part.approval = { id: `${String(part.toolCallId)}:denied`, approved: false, reason: outcome.reason };
  }
}

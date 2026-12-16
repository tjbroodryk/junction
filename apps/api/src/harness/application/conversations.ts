import { Inject, Injectable } from '@nestjs/common';
import type { AgentDefinition, CompactionChoice, UIMessage } from '@junction/shared/v1';
import { COMPACT_PROCESS_NAME, RUN_PRIORITY } from '@junction/shared/v1';
import { ConflictingState, ContextOverflow, InvariantViolation, NotFound } from '../../kernel/index.js';
import { ErrorKinds } from '../domain/errors.js';
import type { Interrupt } from '../domain/interrupt.js';
import { isTerminalRun, type Run } from '../domain/run.js';
import { ConversationMessages } from './conversation-messages.js';
import type { CompactStepOutput } from './executors/compact.executor.js';
import { MODEL_CATALOG, type ModelCatalog } from './model-catalog.js';
import { HARNESS_STORE, TRANSCRIPT_STORE, type ConversationSummary, type HarnessStore, type InboxMessage, type TranscriptStore } from './ports.js';
import { RunService } from './run.service.js';

/** How long `compact` waits for its run before answering with where to follow it. */
const COMPACT_WAIT_MS = 120_000;

/** A conversation and the run on it now, if any. */
export interface ConversationView {
  summary: ConversationSummary;
  active: Run | null;
}

export interface ConversationDetailView extends ConversationView {
  /** The active run's tool calls waiting on the caller. */
  outstanding: Interrupt[];
  pending: InboxMessage[];
}

export interface CancelledConversation {
  cancelledRunId: string | null;
  cancelledToolCalls: number;
  droppedMessages: number;
}

export interface CompactedConversation {
  compacted: boolean;
  messageId: string | null;
  compactedCount: number;
  tokensBefore: number;
  tokensAfter: number;
}

/**
 * A conversation's record and the maintenance on it: made, read, its
 * waiting messages taken back, its run stopped, compacted on demand. Turns
 * are taken elsewhere (`VercelChat`, or `RunService.start` with a
 * `conversationId`).
 */
@Injectable()
export class Conversations {
  constructor(
    private readonly runs: RunService,
    private readonly sent: ConversationMessages,
    @Inject(TRANSCRIPT_STORE) private readonly transcript: TranscriptStore,
    @Inject(HARNESS_STORE) private readonly store: HarnessStore,
    @Inject(MODEL_CATALOG) private readonly catalog: ModelCatalog,
  ) {}

  async create(
    tenantId: string,
    input: { externalId: string | null; system: string | null; defaultModelId: string | null; metadata: Record<string, unknown>; messages: UIMessage[] },
  ): Promise<ConversationView> {
    const { id } = await this.transcript.createConversation({
      tenantId,
      externalId: input.externalId,
      system: input.system,
      defaultModelId: input.defaultModelId,
      metadata: input.metadata,
    });
    if (input.messages.length > 0) await this.transcript.appendMessages(tenantId, id, input.messages);
    return this.view(tenantId, id);
  }

  async view(tenantId: string, id: string): Promise<ConversationView> {
    const summary = await this.transcript.getConversation(tenantId, id);
    if (!summary) throw new NotFound('conversation', id);
    return { summary, active: await this.runs.activeRunForConversation(id) };
  }

  async detail(tenantId: string, id: string): Promise<ConversationDetailView> {
    const view = await this.view(tenantId, id);
    const outstanding = view.active ? await this.openToolCalls(view.active) : [];
    return { ...view, outstanding, pending: await this.sent.pending(id) };
  }

  async messages(tenantId: string, id: string): Promise<UIMessage[]> {
    await this.existing(tenantId, id);
    return this.transcript.messages(id);
  }

  /** Takes back a message still waiting. `409` once a run has taken it. */
  async unsend(tenantId: string, id: string, messageId: string): Promise<void> {
    await this.existing(tenantId, id);
    await this.sent.unsend(id, messageId);
  }

  async cancel(tenantId: string, id: string, options: { reason: string; drop: boolean }): Promise<CancelledConversation> {
    await this.existing(tenantId, id);
    const droppedMessages = options.drop ? await this.sent.drop(id) : 0;
    const active = await this.runs.activeRunForConversation(id);
    if (!active) return { cancelledRunId: null, cancelledToolCalls: 0, droppedMessages };
    const open = await this.openToolCalls(active);
    await this.runs.cancel(tenantId, active.id, options.reason);
    return { cancelledRunId: active.id, cancelledToolCalls: open.length, droppedMessages };
  }

  /**
   * Compacts the conversation now, whatever its size: the way out of a run
   * that failed with `context_overflow`. Runs as an agent run of
   * `junction.compact` with `compact: 'now'`, so the summary is claimed and
   * metered like any model call, and waits for it. A `ContextOverflow` when
   * even the compacted conversation is more than the model takes: the
   * newest messages alone are too long, and nothing automatic is left.
   */
  async compact(tenantId: string, id: string, options: { model?: string; compaction?: CompactionChoice }): Promise<CompactedConversation> {
    const conversation = await this.transcript.getConversation(tenantId, id);
    if (!conversation) throw new NotFound('conversation', id);
    const active = await this.runs.activeRunForConversation(id);
    if (active) throw new ConflictingState(`Run ${active.id} is in progress on this conversation; compact once it is done, or cancel it.`);
    const model = options.model ?? conversation.defaultModelId;
    if (!model) throw new InvariantViolation('No model: set `model`, or `defaultModelId` on the conversation.');

    const definition: AgentDefinition = {
      kind: 'agent',
      name: COMPACT_PROCESS_NAME,
      model,
      compact: 'now',
      ...(options.compaction ? { compaction: options.compaction } : {}),
    };
    const { run } = await this.runs.start({ tenantId, definition, conversationId: id, trigger: 'api', priority: RUN_PRIORITY.max, builtin: true });
    const done = await this.waitFor(run.id);
    if (done.status === 'failed') {
      if (done.error?.kind === ErrorKinds.ContextOverflow) {
        throw new ContextOverflow(`The conversation is too long even to summarize: ${done.error.message} Start a new conversation.`);
      }
      throw new ConflictingState(`Compaction failed: ${done.error?.message ?? 'unknown error'}`);
    }
    if (done.status !== 'completed') throw new ConflictingState(`Compaction ${run.id} is still ${done.status}; follow it at /v1/runs/${run.id}.`);

    const output = done.output as CompactStepOutput;
    const tokensAfter = output.tokensAfter ?? output.tokens;
    const window = (await this.catalog.require(tenantId, model)).contextWindow;
    if (tokensAfter >= window) {
      throw new ContextOverflow(
        `Compacted, but the conversation is still about ${tokensAfter} tokens, more than the ${window} ${model} takes: the messages kept are too long on their own. Start a new conversation.`,
      );
    }
    return {
      compacted: output.compacted,
      messageId: output.messageId ?? null,
      compactedCount: output.compactedCount ?? 0,
      tokensBefore: output.tokens,
      tokensAfter,
    };
  }

  private async existing(tenantId: string, id: string): Promise<void> {
    if (!(await this.transcript.conversationExists(tenantId, id))) throw new NotFound('conversation', id);
  }

  private async openToolCalls(run: Run): Promise<Interrupt[]> {
    const open = await this.store.listOpenInterruptsUnderRoot(run.rootRunId);
    return open.filter((interrupt) => interrupt.runId === run.id && interrupt.kind === 'tool_call');
  }

  /** Polls the run until it has parked or finished. */
  private async waitFor(runId: string): Promise<Run> {
    const started = Date.now();
    for (;;) {
      const run = await this.store.getRun(runId);
      if (!run) throw new NotFound('run', runId);
      if (isTerminalRun(run.status) || run.status === 'waiting') return run;
      if (Date.now() - started > COMPACT_WAIT_MS) return run;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

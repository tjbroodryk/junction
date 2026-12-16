import { Inject, Injectable } from '@nestjs/common';
import { RUN_PRIORITY, type AgentDefinition, type VercelChatBody } from '@junction/shared/v1';
import { reconcile } from '../../conversations/domain/history.js';
import { ConflictingState, InvariantViolation, NotFound } from '../../kernel/index.js';
import type { Interrupt } from '../domain/interrupt.js';
import { isTerminalRun, type Run } from '../domain/run.js';
import { ApprovalOverrides } from './approvals.js';
import { ConversationMessages, type SendResult } from './conversation-messages.js';
import { InterruptService } from './interrupt.service.js';
import { HARNESS_STORE, TRANSCRIPT_STORE, type HarnessStore, type TranscriptStore } from './ports.js';
import { RunService } from './run.service.js';
import { RunSignals } from './run-signals.js';

/**
 * What a chat request turned out to be, for the controller to answer:
 * - `queued`: a message sent to a run already going, answered `202`.
 * - `replay`: a `now` message's run, streamed from its first turn.
 * - `run`: the run to stream, new or carrying on after the client resolved what it waited on.
 */
export type ChatTurn =
  | { kind: 'queued'; conversationId: string; runId: string; sent: SendResult }
  | { kind: 'replay'; conversationId: string; runId: string }
  | { kind: 'run'; conversationId: string; runId: string };

/**
 * The Vercel AI SDK's way in, as a use case: an agent run over UI messages.
 *
 * A request while the conversation's run is waiting is the AI SDK client
 * resolving it: tool outputs from `addToolResult` and approvals from
 * `addToolApprovalResponse` arrive in the assistant message it re-posts.
 * They resolve the run's interrupts, and the same run carries on.
 *
 * Otherwise it is a new turn of the conversation. Into one with history,
 * only new user and system messages are taken: what the agent said is
 * junction's own record, and the client sends it back under the id of the
 * message it was streamed as, which no stored turn has.
 */
@Injectable()
export class VercelChat {
  constructor(
    private readonly runs: RunService,
    private readonly interrupts: InterruptService,
    private readonly overrides: ApprovalOverrides,
    private readonly messages: ConversationMessages,
    private readonly signals: RunSignals,
    @Inject(TRANSCRIPT_STORE) private readonly transcript: TranscriptStore,
    @Inject(HARNESS_STORE) private readonly store: HarnessStore,
  ) {}

  async turn(tenantId: string, body: VercelChatBody, signal: AbortSignal): Promise<ChatTurn> {
    if (!body || typeof body.agent !== 'object' || body.agent === null) throw new InvariantViolation('`agent` is required: the agent definition.');
    if (!Array.isArray(body.messages)) throw new InvariantViolation('`messages` is required: the UI messages so far.');
    if (body.trigger === 'regenerate-message') {
      throw new InvariantViolation('Regenerating is not supported: junction keeps the history as it happened. Send a new message, or start a new conversation.');
    }
    if (body.approvals !== undefined && (typeof body.approvals !== 'object' || body.approvals === null)) {
      throw new InvariantViolation('`approvals` is `{ conversation?, run? }`: an override for each.');
    }

    let conversationId = body.conversationId;
    if (conversationId) {
      if (!(await this.transcript.conversationExists(tenantId, conversationId))) throw new NotFound('conversation', conversationId);
    } else {
      conversationId = (
        await this.transcript.createConversation({
          tenantId,
          externalId: body.id ?? null,
          system: body.agent.system ?? null,
          defaultModelId: body.agent.model,
        })
      ).id;
    }

    // Before the turn: the conversation's is kept for it, and reaches a run
    // already on it; a run's goes to the one going, or the one about to start.
    if (body.approvals?.conversation !== undefined) await this.overrides.setForConversation(tenantId, conversationId, body.approvals.conversation);
    const active = await this.runs.activeRunForConversation(conversationId);
    if (active && body.approvals?.run !== undefined) await this.overrides.setForRun(tenantId, active.rootRunId, body.approvals.run);
    const resolved = active ? await this.continued(tenantId, active, body.messages) : 0;

    // A new message while the run goes on: sent to the conversation, not refused.
    if (active && resolved === 0) {
      const sent = await this.sent(tenantId, conversationId, active, body);
      const runId = sent.runId ?? active.id;
      if (body.mode !== 'now') return { kind: 'queued', conversationId, runId, sent };
      // From its first turn, as a reconnect is: it may be well under way by the time it is found.
      if (!(await this.followUpExists(runId, active.id, signal))) throw new NotFound('run', runId);
      return { kind: 'replay', conversationId, runId };
    }

    const run = active ?? (await this.started(tenantId, conversationId, body));
    return { kind: 'run', conversationId, runId: run.id };
  }

  /** The run going on the chat the AI SDK names by its own id (or ours), for a reconnect. */
  async activeRun(tenantId: string, chatId: string): Promise<{ conversationId: string; run: Run } | null> {
    const conversationId =
      (await this.transcript.conversationIdFor(tenantId, chatId)) ?? ((await this.transcript.conversationExists(tenantId, chatId)) ? chatId : null);
    const run = conversationId ? await this.runs.activeRunForConversation(conversationId) : null;
    return conversationId && run ? { conversationId, run } : null;
  }

  /**
   * The posted user messages the conversation does not have, sent to it:
   * the last with the request's `mode`, any before it queued. One already
   * sent, queued and still waiting, is found again by its id rather than
   * sent twice. None at all is the second turn too soon it always was.
   */
  private async sent(tenantId: string, conversationId: string, active: Run, body: VercelChatBody): Promise<SendResult> {
    const stored = new Set((await this.transcript.messages(conversationId)).map((message) => message.id));
    const fresh = body.messages.filter((message) => message.role === 'user' && !stored.has(message.id));
    const last = fresh.at(-1);
    if (!last) throw new ConflictingState(`Run ${active.id} is still in progress on this conversation; resolve what it is waiting on, send a new message, or cancel it.`);
    for (const message of fresh.slice(0, -1)) await this.messages.send({ tenantId, conversationId, message, mode: 'queue' });
    return this.messages.send({ tenantId, conversationId, message: last, mode: body.mode ?? 'queue' });
  }

  /**
   * Whether the run a `now` message started exists, waiting for it: it is
   * written as the run it replaces ends, so until then this watches for that
   * run's end. False if that run ended and none followed it.
   */
  private async followUpExists(runId: string, replacing: string, signal: AbortSignal): Promise<boolean> {
    const watch = this.signals.watch(replacing, { endOnly: true });
    try {
      for (;;) {
        if (await this.store.getRun(runId)) return true;
        if (signal.aborted) return false;
        const old = await this.store.getRun(replacing);
        if (!old) return false;
        if (isTerminalRun(old.status)) {
          // Started in the transaction that ended the old one, unless the
          // message landed as that ended on its own: then just after.
          for (let tries = 0; tries < 20; tries += 1) {
            if (await this.store.getRun(runId)) return true;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          return false;
        }
        await watch.next(signal);
      }
    } finally {
      watch.close();
    }
  }

  /**
   * A new turn: the new messages stored, then a run of the agent with the
   * caller's options laid over it. The whole history or only the newest
   * message land the same way: stored history wins, the request may only
   * add, and a message placed before a stored one is a diverged history,
   * refused with the stored ids (`reconcile`).
   */
  private async started(tenantId: string, conversationId: string, body: VercelChatBody): Promise<Run> {
    // A conversation with nothing stored yet takes the history whole: a
    // stateless caller (`generateText`-style, a full transcript each time)
    // starts here, and its assistant turns are the only record of them.
    // Into one with history, what the agent said is junction's own record,
    // so a posted assistant message is dropped whatever its id.
    const stored = await this.transcript.messages(conversationId);
    const posted = stored.length === 0 ? body.messages : body.messages.filter((message) => message.role !== 'assistant');
    const { append } = reconcile(
      stored.map((message, position) => ({ id: message.id, position })),
      posted,
    );
    if (append.length > 0) await this.transcript.appendMessages(tenantId, conversationId, append);

    const definition: AgentDefinition = {
      ...body.agent,
      kind: 'agent',
      ...(body.approval ? { approval: body.approval } : {}),
      ...(body.resources ? { resources: body.resources } : {}),
      ...(body.compaction !== undefined ? { compaction: body.compaction } : {}),
      ...(body.maxTurns !== undefined ? { maxTurns: body.maxTurns } : {}),
      ...(body.plugins ? { plugins: body.plugins } : {}),
      ...(body.context ? { context: body.context } : {}),
    };
    const { run } = await this.runs.start({
      tenantId,
      definition,
      conversationId,
      trigger: 'chat',
      priority: body.priority ?? RUN_PRIORITY.max,
      ...(body.groupKey ? { groupKey: body.groupKey } : {}),
      ...(body.idempotencyKey ? { idempotencyKey: body.idempotencyKey } : {}),
      ...(body.metadata ? { metadata: body.metadata } : {}),
      ...(body.approvals?.run ? { approvals: body.approvals.run } : {}),
    });
    return run;
  }

  /**
   * The client resolving what the run is waiting on. Each tool part of a
   * re-posted assistant message that has an output, or an approval
   * response, resolves the open interrupt it names. How many it resolved:
   * none, and the request is a new message (`sent`).
   */
  private async continued(tenantId: string, active: Run, messages: VercelChatBody['messages']): Promise<number> {
    const open = (await this.store.listOpenInterruptsUnderRoot(active.rootRunId)).filter((interrupt) => interrupt.runId === active.id);
    let resolved = 0;
    for (const message of messages) {
      if (message.role !== 'assistant') continue;
      for (const part of message.parts as ToolPart[]) {
        if (!part.toolCallId) continue;
        const resolution = resolutionIn(part, open);
        if (!resolution) continue;
        const { applied } = await this.interrupts.resolve(tenantId, resolution.interrupt.id, resolution.body, 'ai-sdk');
        if (applied) resolved += 1;
      }
    }
    return resolved;
  }
}

/** The fields of an AI SDK tool part this reads. */
interface ToolPart {
  toolCallId?: string;
  state?: string;
  output?: unknown;
  errorText?: string;
  approval?: { id: string; approved?: boolean; reason?: string };
}

function resolutionIn(part: ToolPart, open: Interrupt[]): { interrupt: Interrupt; body: Record<string, unknown> } | null {
  if (part.state === 'approval-responded' && part.approval) {
    const approval = open.find((interrupt) => interrupt.kind === 'approval' && (interrupt.id === part.approval?.id || interrupt.payload.toolCallId === part.toolCallId));
    return approval ? { interrupt: approval, body: { approved: part.approval.approved === true, ...(part.approval.reason ? { reason: part.approval.reason } : {}) } } : null;
  }
  const call = open.find(
    (interrupt) => interrupt.kind === 'tool_call' && interrupt.payload.toolCallId === part.toolCallId && interrupt.payload.awaitingApproval !== true && interrupt.payload.awaitingRetry !== true,
  );
  if (!call) return null;
  if (part.state === 'output-available') return { interrupt: call, body: { outcome: 'success', output: part.output ?? null } };
  if (part.state === 'output-error') return { interrupt: call, body: { outcome: 'error', errorText: part.errorText ?? 'The tool failed.' } };
  if (part.state === 'output-denied') return { interrupt: call, body: { outcome: 'denied', ...(part.approval?.reason ? { reason: part.approval.reason } : {}) } };
  return null;
}

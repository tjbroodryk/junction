import { Inject, Injectable, Logger } from '@nestjs/common';
import type { ApprovalOverride, RunApprovals, SetConversationApprovalsResult, SetRunApprovalsResult } from '@junction/shared/v1';
import { EVENT_PUBLISHER, type EventPublisher } from '../../event-bus/application/event-bus.js';
import { InvariantViolation, NotFound } from '../../kernel/index.js';
import { APPROVED_BY_OVERRIDE, approvalOverrideProblem, normalizedOverride, overridesSay } from '../domain/approval.js';
import { InterruptKeys } from '../domain/interrupt.js';
import { isTerminalRun, type Run } from '../domain/run.js';
import { approvalsChangedEvent } from './events.js';
import { InterruptService } from './interrupt.service.js';
import { HARNESS_STORE, TRANSCRIPT_STORE, type HarnessStore, type TranscriptStore } from './ports.js';
import { ToolHandOuts } from './tool-hand-outs.js';

/**
 * Which tools ask first, changed while runs go on: for a run and
 * everything under it, or for every run on a conversation.
 *
 * Setting one is the only work it adds, all of it on the click: the
 * override is written to every live run of the tree, so a step deciding a
 * call reads nothing it was not reading already. Then what is already out
 * is brought in line. Approvals waiting on a tool now allowed are approved;
 * calls to a tool now required that are on a queue and not yet with a
 * worker are taken back behind an approval. A call already with a worker,
 * or a caller running it, or a child already started, is left to finish.
 *
 * Two races are closed where they happen instead: the insert that writes a
 * tool call reads the root's overrides again (`require`), and an advance
 * approves any approval its run's overrides now allow (`allow`).
 */
@Injectable()
export class ApprovalOverrides {
  private readonly logger = new Logger(ApprovalOverrides.name);

  constructor(
    @Inject(HARNESS_STORE) private readonly store: HarnessStore,
    @Inject(TRANSCRIPT_STORE) private readonly transcript: TranscriptStore,
    private readonly interrupts: InterruptService,
    @Inject(EVENT_PUBLISHER) private readonly events: EventPublisher,
    private readonly handOuts: ToolHandOuts,
  ) {}

  /** The run's root, and the overrides it is under. */
  async forRun(tenantId: string, runId: string): Promise<{ rootRunId: string; approvals: RunApprovals | null }> {
    const root = await this.rootOf(tenantId, runId);
    return { rootRunId: root.id, approvals: root.approvals };
  }

  /** For the run's root and everything under it. A run below the root sets its root's: the tree is one thing to approve. */
  async setForRun(tenantId: string, runId: string, override: ApprovalOverride | null): Promise<SetRunApprovalsResult> {
    const normalized = checked(override);
    const root = await this.rootOf(tenantId, runId);
    const { approvals } = await this.store.setTreeApprovals(root.id, 'run', normalized);
    const approved = await this.bringInLine(tenantId, root.id, approvals);
    await this.publish(root, 'run', approvals);
    return { rootRunId: root.id, approvals, approved };
  }

  async forConversation(tenantId: string, conversationId: string): Promise<ApprovalOverride | null> {
    const found = await this.transcript.conversationApprovals(tenantId, conversationId);
    if (found === undefined) throw new NotFound('conversation', conversationId);
    return found;
  }

  /** Kept on the conversation for every run after, and written to the run on it now, if one is. */
  async setForConversation(tenantId: string, conversationId: string, override: ApprovalOverride | null): Promise<SetConversationApprovalsResult> {
    const normalized = checked(override);
    if (!(await this.transcript.setConversationApprovals(tenantId, conversationId, normalized))) throw new NotFound('conversation', conversationId);
    const roots = new Map<string, Run>();
    for (const run of await this.store.listRunsForConversation(conversationId)) {
      if (run.tenantId === tenantId && !isTerminalRun(run.status) && run.id === run.rootRunId) roots.set(run.id, run);
    }
    const approved: string[] = [];
    for (const root of roots.values()) {
      const { approvals } = await this.store.setTreeApprovals(root.id, 'conversation', normalized);
      approved.push(...(await this.bringInLine(tenantId, root.id, approvals)));
      await this.publish(root, 'conversation', approvals);
    }
    return { conversationId, override: normalized, approved };
  }

  /** Approves what is now allowed and takes back what is now required. The approvals it approved. */
  private async bringInLine(tenantId: string, rootRunId: string, approvals: RunApprovals | null): Promise<string[]> {
    const open = await this.store.listOpenInterruptsUnderRoot(rootRunId);
    const approved: string[] = [];
    for (const approval of open.filter((interrupt) => interrupt.kind === 'approval')) {
      if (overridesSay(approvals, String(approval.payload.toolName)) !== 'allow') continue;
      const { applied } = await this.interrupts.resolve(tenantId, approval.id, { approved: true }, APPROVED_BY_OVERRIDE);
      if (applied) approved.push(approval.id);
    }

    // On a queue and not yet with a worker. One a caller runs has no such
    // moment to catch, and one a person already approved stays approved.
    const required = open.filter(
      (interrupt) =>
        interrupt.kind === 'tool_call' &&
        typeof interrupt.payload.queue === 'string' &&
        interrupt.payload.awaitingApproval !== true &&
        interrupt.payload.awaitingRetry !== true &&
        overridesSay(approvals, String(interrupt.payload.toolName)) === 'require',
    );
    if (required.length === 0) return approved;
    const unapproved = [];
    for (const call of required) {
      if (!(await this.store.findInterrupt(call.runId, InterruptKeys.approval(String(call.payload.toolCallId))))) unapproved.push(call);
    }
    const taken = new Set(await this.handOuts.withdraw(unapproved.map((call) => call.id)));
    for (const call of unapproved) if (taken.has(call.id)) await this.interrupts.putBehindApproval(call);
    return approved;
  }

  private async rootOf(tenantId: string, runId: string): Promise<Run> {
    const run = await this.store.getRun(runId);
    if (!run || run.tenantId !== tenantId) throw new NotFound('run', runId);
    if (run.id === run.rootRunId) return run;
    const root = await this.store.getRun(run.rootRunId);
    if (!root) throw new NotFound('run', run.rootRunId);
    return root;
  }

  private async publish(root: Run, scope: 'run' | 'conversation', approvals: RunApprovals | null): Promise<void> {
    try {
      await this.events.publish([approvalsChangedEvent(root, scope, approvals)]);
    } catch (error) {
      this.logger.warn(`Could not publish approvals for ${root.id}: ${String(error)}`);
    }
  }
}

function checked(override: ApprovalOverride | null): ApprovalOverride | null {
  if (override === null) return null;
  const problem = approvalOverrideProblem(override);
  if (problem) throw new InvariantViolation(problem);
  return normalizedOverride(override);
}

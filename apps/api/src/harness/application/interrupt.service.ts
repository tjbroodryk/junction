import { Inject, Injectable, Logger } from '@nestjs/common';
import { CLOCK, ConflictingState, InterruptId, InvariantViolation, NotFound, type Clock } from '../../kernel/index.js';
import type { ToolOutcome, ToolRetry } from '@junction/shared/v1';
import type { NewBusEvent } from '../../event-bus/domain/bus-event.js';
import { reportedUsage, type Usage } from '../domain/resources.js';
import { backoffMs, mayRetry, resolveRetry, retryPolicyProblem } from '../domain/retry.js';
import { ResourceLedger, heldBy } from './resource-ledger.js';
import { InterruptKeys, type Interrupt, type NewInterrupt, type OfferedCall } from '../domain/interrupt.js';
import { modelCallResolutionProblems } from '../domain/model-call.js';
import type { Run } from '../domain/run.js';
import type { ChildTool } from '../domain/tools.js';
import { evaluateExpression } from '@junction/workflow';
import { openToolChild, startChildOf, startToolChild, type ToolChildCall } from './tool-children.js';
import { ToolHandOuts } from './tool-hand-outs.js';
import { EVENT_PUBLISHER, type EventPublisher } from '../../event-bus/application/event-bus.js';
import { Metrics } from '../../observability/metrics.js';
import { interruptEvent, interruptRetryingEvent } from './events.js';
import {
  CONTINUATION_SCHEDULER,
  HARNESS_STORE,
  TRANSCRIPT_STORE,
  type ContinuationScheduler,
  type HarnessStore,
  type TranscriptStore,
} from './ports.js';

/**
 * The SDK-facing ledger of tool calls, so the conversation endpoints can list
 * what a caller owes without reading the interrupt table. Postgres writes the
 * `tool_call` table; in memory it is not needed.
 */
export interface ToolCallLedger {
  record(input: {
    tenantId: string;
    conversationId: string | null;
    runId: string;
    frameId: string;
    interruptId: string;
    toolCallId: string;
    toolName: string;
    ordinal: number;
    input: unknown;
    awaitingApproval: boolean;
  }): Promise<void>;
  /** Its approval came through: the caller may run it now. */
  approved(interruptId: string): Promise<void>;
  resolved(
    interruptId: string,
    outcome: { status: ToolCallResolution; output?: unknown; errorText?: string; reason?: string; resolvedBy?: string | null },
  ): Promise<void>;
}

/** How a call on the ledger closed: a `ToolOutcome`, or cancelled with its run. */
export type ToolCallResolution = ToolOutcome | 'cancelled';

export const TOOL_CALL_LEDGER = Symbol('ToolCallLedger');

export class NoopToolCallLedger implements ToolCallLedger {
  async record(): Promise<void> {}
  async approved(): Promise<void> {}
  async resolved(): Promise<void> {}
}

/** Which approvals `resolveApprovals` answers: these, or every one waiting under a run's tree. */
export type ApprovalTarget = { kind: 'ids'; ids: readonly string[] } | { kind: 'run'; runId: string; tools?: readonly string[] };

/** Creates child runs. Named rather than imported: `RunService` needs this service too. */
export interface ChildRunStarter {
  startChild(parent: Run, spec: {
    childRunId: string;
    parentInterruptId: string;
    agent: Omit<import('@junction/shared/v1').AgentDefinition, 'kind'> | null;
    workflow: Omit<import('@junction/shared/v1').WorkflowDefinition, 'kind'> | null;
    input: unknown;
  }): Promise<Run>;
}

export const CHILD_RUN_STARTER = Symbol('ChildRunStarter');

/**
 * Opens and resolves interrupts — every kind, one path.
 *
 * `resolve` is the only way a run that is waiting starts moving again, and it
 * does three things in a fixed order: apply the kind's side effect (write the
 * tool outcome into the transcript, clear the approval, record the child's
 * result), mark the row resolved, and wake the run. A second resolution of
 * the same interrupt finds it closed and does nothing, which is what makes a
 * caller that retries a POST safe.
 */
@Injectable()
export class InterruptService {
  private readonly logger = new Logger(InterruptService.name);

  constructor(
    @Inject(HARNESS_STORE) private readonly store: HarnessStore,
    @Inject(CONTINUATION_SCHEDULER) private readonly scheduler: ContinuationScheduler,
    @Inject(TRANSCRIPT_STORE) private readonly transcript: TranscriptStore,
    @Inject(TOOL_CALL_LEDGER) private readonly ledger: ToolCallLedger,
    @Inject(CHILD_RUN_STARTER) private readonly children: ChildRunStarter,
    @Inject(EVENT_PUBLISHER) private readonly events: EventPublisher,
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly resources: ResourceLedger,
    private readonly handOuts: ToolHandOuts,
  ) {}

  /** An id given is used, for a caller that names the interrupt before it opens (a park, to the queue). */
  async open(inputs: (Omit<NewInterrupt, 'id'> & { id?: string })[]): Promise<Interrupt[]> {
    const opened = await this.store.openInterrupts(
      inputs.map((input) => ({ ...input, id: input.id ?? InterruptId.forRun(input.runId).value })),
    );
    await this.emit(opened);
    return opened;
  }

  /** `open`, with tool calls ready for a worker offered in the same write where the store can: `offered` names them. */
  async openOffering(inputs: Omit<NewInterrupt, 'id'>[]): Promise<{ interrupts: Interrupt[]; offered: OfferedCall[] }> {
    const opened = await this.store.openInterruptsOffering(inputs.map((input) => ({ ...input, id: InterruptId.forRun(input.runId).value })));
    await this.emit(opened.interrupts);
    return opened;
  }

  async get(tenantId: string, id: string): Promise<Interrupt> {
    const interrupt = await this.store.getInterrupt(id);
    if (!interrupt || interrupt.tenantId !== tenantId) throw new NotFound('interrupt', id);
    return interrupt;
  }

  /** Everything open under a root, deepest first. The propagation query. */
  async openUnderRoot(tenantId: string, rootRunId: string): Promise<Interrupt[]> {
    const open = await this.store.listOpenInterruptsUnderRoot(rootRunId);
    return open.filter((interrupt) => interrupt.tenantId === tenantId);
  }

  /**
   * One answer for many approvals: these, or every one waiting under a run's
   * root (for `tools`, when given). All are checked before any is answered, so
   * an unknown id or one that is not an approval changes nothing. Each goes
   * the way a single answer does, so approved calls still claim their
   * resources one by one and go out at their tools' pace.
   */
  async resolveApprovals(
    tenantId: string,
    target: ApprovalTarget,
    answer: { approved: boolean; reason?: string },
    resolvedBy: string | null,
  ): Promise<{ interrupt: Interrupt; applied: boolean }[]> {
    const approvals = await this.approvalsFor(tenantId, target);
    const resolution = { approved: answer.approved, ...(answer.reason ? { reason: answer.reason } : {}) };
    const results: { interrupt: Interrupt; applied: boolean }[] = [];
    for (const approval of approvals) {
      results.push(approval.status === 'open' ? await this.resolve(tenantId, approval.id, resolution, resolvedBy) : { interrupt: approval, applied: false });
    }
    return results;
  }

  private async approvalsFor(tenantId: string, target: ApprovalTarget): Promise<Interrupt[]> {
    switch (target.kind) {
      case 'ids': {
        const approvals = await Promise.all([...new Set(target.ids)].map((id) => this.get(tenantId, id)));
        const other = approvals.find((interrupt) => interrupt.kind !== 'approval');
        if (other) throw new InvariantViolation(`Interrupt ${other.id} is a ${other.kind}, not an approval.`);
        return approvals;
      }
      case 'run': {
        // The run's root, so a run below it answers its whole tree, as an override does.
        const run = await this.store.getRun(target.runId);
        if (!run || run.tenantId !== tenantId) throw new NotFound('run', target.runId);
        const tools = target.tools ? new Set(target.tools) : null;
        return (await this.openUnderRoot(tenantId, run.rootRunId)).filter(
          (interrupt) => interrupt.kind === 'approval' && (!tools || tools.has(String(interrupt.payload.toolName))),
        );
      }
    }
  }

  /**
   * A caller's resolution. The body is interpreted by the interrupt's kind.
   * `handout`, for a tool call: the hand-out the result is for. A result
   * sent again for the hand-out that already closed the call (its first
   * response lost) is told it was applied, `replayed`, and changes nothing.
   */
  async resolve(
    tenantId: string,
    id: string,
    resolution: Record<string, unknown>,
    resolvedBy: string | null,
    handout?: number,
  ): Promise<{ interrupt: Interrupt; applied: boolean; replayed?: boolean }> {
    // A tool result with no retry asked and no usage reported, for a call in
    // a run without a conversation: nothing to check or write first, so the
    // resolve is the one statement. Anything else, or a call that turns out
    // not to be like that, goes the long way below.
    if (resolution.retry === undefined && resolution.usage === undefined) {
      const fast = await this.resolveAndWake([{ id, resolution: { ...resolution, outcome: String(resolution.outcome ?? 'success') }, handout }], resolvedBy, tenantId);
      if (fast) {
        Metrics.ToolResultsApplied.inc({ disposition: toolDisposition(fast.resolution ?? {}) });
        return { interrupt: fast, applied: true };
      }
    }

    const interrupt = await this.get(tenantId, id);
    if (interrupt.status !== 'open') {
      if (handout !== undefined && interrupt.resolvedHandout === handout) return { interrupt, applied: true, replayed: true };
      if (interrupt.kind === 'tool_call') Metrics.ToolResultsApplied.inc({ disposition: 'late' });
      return { interrupt, applied: false };
    }

    switch (interrupt.kind) {
      case 'tool_call': {
        const applied = await this.resolveToolCall(interrupt, resolution, resolvedBy, handout);
        Metrics.ToolResultsApplied.inc({ disposition: toolDisposition(resolution) });
        return applied;
      }
      case 'approval':
        return this.resolveApproval(interrupt, resolution, resolvedBy);
      case 'sub_run':
        throw new ConflictingState('A sub_run interrupt is resolved by its child run finishing, not by a caller.');
      case 'timer':
        throw new ConflictingState('A timer is resolved by time passing.');
      case 'run_group':
        throw new ConflictingState('A run_group interrupt is resolved when the group settles.');
      case 'resource':
        throw new ConflictingState('A resource interrupt is resolved by the resource becoming available.');
      case 'model_call': {
        const problems = modelCallResolutionProblems(resolution);
        if (problems.length > 0) {
          throw new InvariantViolation(`A model_call is resolved with a ModelCallResolution. ${problems.join('; ')}`);
        }
        // The request is the transcript again: dropped once answered, so the row a plan reads stays small.
        await this.store.patchInterruptPayload(interrupt.id, { request: null });
        return this.markResolved(interrupt, resolution, resolvedBy);
      }
      default:
        return this.markResolved(interrupt, resolution, resolvedBy);
    }
  }

  /** The agent/step path: a result for a tool the caller ran. */
  private async resolveToolCall(
    interrupt: Interrupt,
    resolution: Record<string, unknown>,
    resolvedBy: string | null,
    handout?: number,
  ): Promise<{ interrupt: Interrupt; applied: boolean }> {
    if (interrupt.payload.awaitingApproval === true) {
      throw new ConflictingState(
        `Tool call ${String(interrupt.payload.toolCallId)} is awaiting approval and cannot be completed yet.`,
      );
    }
    if (interrupt.payload.awaitingRetry === true) {
      throw new ConflictingState(
        `Tool call ${String(interrupt.payload.toolCallId)} is waiting to be retried at ${String(interrupt.payload.retryAt)}; resolve the next attempt.`,
      );
    }
    const outcome = String(resolution.outcome ?? 'success');
    const declared = interrupt.heldClaims;
    const { usage, problem } = reportedUsage(declared, resolution.usage);
    if (problem) throw new InvariantViolation(problem);
    if (resolution.retry !== undefined) {
      if (outcome !== 'error') throw new InvariantViolation('`retry` goes with an `error` outcome only.');
      const retryProblem = retryPolicyProblem(resolution.retry);
      if (retryProblem) throw new InvariantViolation(retryProblem);
      const retrying = await this.scheduleRetry(interrupt, resolution, usage);
      if (retrying) return { interrupt: retrying, applied: true };
      // Out of attempts: the error is reported like any other.
    }
    const conversationId = await this.conversationOf(interrupt);
    const toolCallId = String(interrupt.payload.toolCallId);

    // A run without a conversation has no transcript, and the ledger records only calls in one.
    if (conversationId) {
      await this.transcript.applyToolOutcome(conversationId, toolCallId, toolOutcome(outcome, resolution));
      await this.ledger.resolved(interrupt.id, {
        status: outcome === 'success' || outcome === 'denied' ? outcome : 'error',
        output: resolution.output,
        errorText: typeof resolution.errorText === 'string' ? resolution.errorText : undefined,
        reason: typeof resolution.reason === 'string' ? resolution.reason : undefined,
        resolvedBy,
      });
    }
    return this.markResolved(interrupt, { outcome, ...resolution }, resolvedBy, handout);
  }

  /**
   * The conversation of a tool call's run, as the call recorded it when it
   * opened: a string, or null for a run without one. A call opened before it
   * was recorded (the field absent) is found by reading the run.
   */
  private async conversationOf(interrupt: Interrupt): Promise<string | null> {
    const recorded = interrupt.payload.conversationId;
    if (typeof recorded === 'string' || recorded === null) return recorded;
    return (await this.store.getRun(interrupt.runId))?.conversationId ?? null;
  }

  /**
   * The caller says the call failed and is worth another go. The interrupt
   * stays open, marked `awaitingRetry` until `retryAt`; the attempt's share of
   * its reservation is settled at what it reported; and the harness hands the
   * call out again once the backoff is up and the tool's resources admit it.
   * Null when the policy allows no more attempts.
   */
  private async scheduleRetry(interrupt: Interrupt, resolution: Record<string, unknown>, usage: Usage | null): Promise<Interrupt | null> {
    const asked = resolution.retry as ToolRetry;
    const policy = resolveRetry(asked);
    const attempt = typeof interrupt.payload.attempt === 'number' ? interrupt.payload.attempt : 1;
    const now = this.clock.now();
    if (!mayRetry(policy, attempt, now.getTime() - interrupt.createdAt.getTime())) return null;

    const delayMs = asked.retryAfterMs ?? backoffMs(policy, attempt);
    const held = heldBy(interrupt);
    const patched = await this.store.patchInterruptPayload(
      interrupt.id,
      {
        awaitingRetry: true,
        retryAt: new Date(now.getTime() + delayMs).toISOString(),
        attempt: attempt + 1,
        lastError: typeof resolution.errorText === 'string' ? resolution.errorText : 'The tool failed.',
      },
      held ? { reservationId: null, settledHolds: [...interrupt.settledHolds, { ...held, usage }] } : {},
    );
    if (!patched) return null;
    if (held) await this.resources.attemptFinished(held.reservationId, interrupt.runId);
    await this.publish([interruptRetryingEvent(patched)]);
    await this.scheduler.wake(patched.runId, { delayMs, dedupeKey: `${patched.runId}:retry:${patched.id}:${attempt}` });
    return patched;
  }

  /**
   * Hands a retried tool call out again, holding `reservationId` if the
   * tool's resources admitted it. Announced as opened, so a caller that
   * runs tools on `interrupt.opened` runs this attempt too.
   */
  async handOutRetry(interruptId: string, reservationId: string | null): Promise<Interrupt | null> {
    const interrupt = await this.store.getInterrupt(interruptId);
    if (interrupt?.status !== 'open' || interrupt.payload.awaitingRetry !== true) return null;
    const patched = await this.store.patchInterruptPayload(interruptId, { awaitingRetry: false, retryAt: null }, reservationId ? { reservationId } : {});
    if (patched) {
      await this.handOuts.offer([patched]);
      await this.emit([patched]);
    }
    return patched;
  }

  /**
   * An approved call, out at last: holding `reservationId` when its
   * resources admitted it. A `tool_call` is cleared to run, offered to its
   * queue and announced as opened, so a caller that runs tools on
   * `interrupt.opened` runs it now. A `sub_run` starts its child, then
   * takes the reservation for the child's life.
   *
   * `held`: the reservation is the call's now. `closed`: the child finished
   * before the reservation could be attached; its keys settle at their
   * estimate. Null: nothing to hand out (cancelled, or already out).
   */
  async handOutApproved(interruptId: string, reservationId: string | null): Promise<'held' | 'closed' | null> {
    const interrupt = await this.store.getInterrupt(interruptId);
    if (interrupt?.status !== 'open') return null;
    const hold = reservationId ? { reservationId } : {};

    if (interrupt.kind === 'tool_call') {
      if (interrupt.payload.awaitingApproval !== true) return null;
      const patched = await this.store.patchInterruptPayload(interruptId, { awaitingApproval: false }, hold);
      if (!patched) return null;
      await this.ledger.approved(patched.id);
      await this.handOuts.offer([patched]);
      await this.emit([patched]);
      return 'held';
    }

    if (interrupt.kind !== 'sub_run' || interrupt.payload.awaitingAdmission !== true) return null;
    const approval = await this.store.findInterrupt(interrupt.runId, InterruptKeys.approval(String(interrupt.payload.toolCallId)));
    const run = await this.store.getRun(interrupt.runId);
    if (!approval || !run) return null;
    // Started first, then the flag cleared: a step lost between the two
    // finds it still set, and starting the child again is a no-op.
    await startChildOf(this.children, childCallOf(run, approval), interrupt);
    const patched = await this.store.patchInterruptPayload(interruptId, { awaitingAdmission: false }, hold);
    if (patched) await this.emit([patched]);
    return patched ? 'held' : 'closed';
  }

  /**
   * A tool call taken back off its queue because an override now says it
   * asks first: behind an approval after all, and holding nothing. Its share
   * of the step's reservation settles at zero (it ran nothing); approved, its
   * `tool.approved` step claims again. Null when it is no longer open.
   */
  async putBehindApproval(toolCall: Interrupt): Promise<Interrupt | null> {
    const held = heldBy(toolCall);
    // Kept as a settled hold that used nothing, as a retried attempt's is, so its reservation settles once no one else holds it.
    const unused = held ? { ...held, usage: Object.fromEntries(held.heldClaims.map((claim) => [claim.meter, 0])) } : null;
    const patched = await this.store.patchInterruptPayload(
      toolCall.id,
      { awaitingApproval: true },
      unused ? { reservationId: null, settledHolds: [...toolCall.settledHolds, unused] } : {},
    );
    if (!patched) return null;
    if (held) await this.resources.attemptFinished(held.reservationId, toolCall.runId);
    const toolCallId = String(toolCall.payload.toolCallId);
    const [approval] = await this.open([
      {
        runId: toolCall.runId,
        rootRunId: toolCall.rootRunId,
        tenantId: toolCall.tenantId,
        frameId: toolCall.frameId,
        kind: 'approval',
        key: InterruptKeys.approval(toolCallId),
        payload: { subject: 'tool_call', toolCallId, toolName: toolCall.payload.toolName, input: toolCall.payload.input },
      },
    ]);
    await this.emit([patched]);
    return approval ?? null;
  }

  private async resolveApproval(
    interrupt: Interrupt,
    resolution: Record<string, unknown>,
    resolvedBy: string | null,
  ): Promise<{ interrupt: Interrupt; applied: boolean }> {
    const approved = resolution.approved === true;
    const reason = typeof resolution.reason === 'string' ? resolution.reason : undefined;
    const toolCallId = String(interrupt.payload.toolCallId);
    const run = await this.store.getRun(interrupt.runId);
    if (!run) throw new NotFound('run', interrupt.runId);

    // Approved, a call with resources to claim stays waiting: the harness
    // plans its `tool.approved` step, which claims them and then hands it out
    // or starts its child. One with none to claim goes now.
    if (interrupt.payload.subject === 'tool_call') {
      const toolCall = await this.store.findInterrupt(interrupt.runId, `tool_call:${toolCallId}`);
      if (toolCall && toolCall.status === 'open') {
        if (approved) {
          if (toolCall.heldClaims.length === 0) await this.handOutApproved(toolCall.id, null);
        } else {
          // A denial closes the tool call as well: there is nothing left for
          // the caller to run, and the model needs to hear why.
          if (run.conversationId) {
            await this.transcript.applyToolOutcome(run.conversationId, toolCallId, {
              state: 'output-denied',
              reason: reason ?? 'denied',
            });
          }
          await this.ledger.resolved(toolCall.id, { status: 'denied', reason, resolvedBy });
          await this.resolveAndWake([{ id: toolCall.id, resolution: { outcome: 'denied', reason } }], resolvedBy);
        }
      }
    }

    if (interrupt.payload.subject === 'sub_run') {
      if (approved) {
        const call = childCallOf(run, interrupt);
        // The `sub_run` stands for the call until its child starts, so the orchestrator waits on it.
        if (interrupt.heldClaims.length === 0) await startToolChild((inputs) => this.open(inputs), this.children, call);
        else await openToolChild((inputs) => this.open(inputs), call, interrupt.heldClaims);
      } else if (run.conversationId) {
        await this.transcript.applyToolOutcome(run.conversationId, toolCallId, {
          state: 'output-denied',
          reason: reason ?? 'denied',
        });
      }
    }

    return this.markResolved(interrupt, { approved, ...(reason ? { reason } : {}) }, resolvedBy);
  }

  /**
   * A child run reached a terminal state. Called by the harness, never by a
   * caller. For an agent parent the child's output becomes the tool result.
   */
  async resolveSubRun(
    parentInterruptId: string,
    child: { status: 'completed' | 'failed' | 'cancelled'; output: unknown; error: Run['error'] },
  ): Promise<void> {
    const interrupt = await this.store.getInterrupt(parentInterruptId);
    if (!interrupt || interrupt.status !== 'open') return;
    const parent = await this.store.getRun(interrupt.runId);
    const toolCallId = typeof interrupt.payload.toolCallId === 'string' ? interrupt.payload.toolCallId : null;

    if (parent?.conversationId && toolCallId) {
      if (child.status === 'completed') {
        await this.transcript.applyToolOutcome(parent.conversationId, toolCallId, {
          state: 'output-available',
          output: subRunToolOutput(child.output),
        });
      } else {
        await this.transcript.applyToolOutcome(parent.conversationId, toolCallId, {
          state: 'output-error',
          errorText:
            child.status === 'cancelled'
              ? 'The sub-agent run was cancelled.'
              : `The sub-agent run failed: ${child.error?.message ?? 'unknown error'}`,
        });
      }
    }

    await this.markResolved(
      interrupt,
      { status: child.status, output: child.output ?? null, error: child.error ?? null },
      null,
    );
  }

  /** A timer came due, a deadline passed. */
  async fire(interrupt: Interrupt, status: 'resolved' | 'expired'): Promise<void> {
    const updated = await this.store.resolveInterrupt(
      interrupt.id,
      { firedAt: this.clock.now().toISOString() },
      null,
      status,
    );
    if (updated) {
      await this.emit([updated]);
      await this.resources.closed([updated]);
      await this.scheduler.wake(updated.runId);
    }
  }

  /** An event from outside: every open `wait_event` for it under the scope resolves. */
  async deliverEvent(
    tenantId: string,
    event: string,
    payload: Record<string, unknown>,
    rootRunId?: string,
  ): Promise<number> {
    const candidates = await this.store.listOpenInterrupts({
      tenantId,
      kind: 'event',
      payloadEquals: { key: 'event', value: event },
      ...(rootRunId ? { rootRunId } : {}),
    });
    const waiting = candidates.filter((interrupt) => this.matches(interrupt, payload));
    if (waiting.length > 0) await this.resolveAndWake(waiting.map((interrupt) => ({ id: interrupt.id, resolution: { event, payload } })), null);
    return waiting.length;
  }

  /**
   * A `wait_event` node's `match`, a CEL expression over the event payload.
   * One that cannot be evaluated against this payload does not match it,
   * rather than failing the delivery for every other node waiting on it.
   */
  private matches(interrupt: Interrupt, payload: Record<string, unknown>): boolean {
    const match = interrupt.payload.match;
    if (typeof match !== 'string' || match.length === 0) return true;
    try {
      return evaluateExpression(match, { event: payload }) === true;
    } catch (error) {
      this.logger.warn(`match on ${interrupt.id} could not be evaluated: ${String(error)}`);
      return false;
    }
  }

  /** A run group settled: every run waiting on it continues. */
  async groupSettled(tenantId: string, groupKey: string, summary: Record<string, unknown>): Promise<void> {
    const waiting = await this.store.listOpenInterrupts({
      tenantId,
      kind: 'run_group',
      payloadEquals: { key: 'groupKey', value: groupKey },
    });
    if (waiting.length > 0) await this.resolveAndWake(waiting.map((interrupt) => ({ id: interrupt.id, resolution: summary })), null);
  }

  /**
   * The drain's resolutions of parked steps (granted, or never going to be):
   * resolved in one statement, their events in one publish, and each run
   * woken (once, however many of its steps were resolved), the wakes sent
   * together. Returns the ids that were still open.
   */
  async resolveResources(resolutions: readonly { id: string; resolution: Record<string, unknown> }[]): Promise<string[]> {
    const { interrupts, wake } = await this.store.resolveInterrupts({ resolutions, resolvedBy: null });
    if (interrupts.length === 0) return [];
    await this.emit(interrupts);
    await Promise.all(wake.map((runId) => this.scheduler.wake(runId, { priority: 'urgent' })));
    return interrupts.map((interrupt) => interrupt.id);
  }

  private async markResolved(
    interrupt: Interrupt,
    resolution: Record<string, unknown>,
    resolvedBy: string | null,
    handout?: number,
  ): Promise<{ interrupt: Interrupt; applied: boolean }> {
    const updated = await this.resolveAndWake([{ id: interrupt.id, resolution, handout }], resolvedBy);
    return updated ? { interrupt: updated, applied: true } : { interrupt, applied: false };
  }

  /**
   * Resolves and does what goes with a resolution: its event, the reservation
   * it held, and a wake, straight away. Only for a run this made due: one
   * already due with no advance on it has a wake coming, and the advance it
   * starts sees this resolution too, so resolutions landing together are one
   * advance without waiting for each other. Null when nothing was resolved.
   */
  private async resolveAndWake(
    resolutions: { id: string; resolution: Record<string, unknown>; handout?: number }[],
    resolvedBy: string | null,
    plainToolCallOf?: string,
  ): Promise<Interrupt | null> {
    const { interrupts, wake } = await this.store.resolveInterrupts({ resolutions, resolvedBy, plainToolCallOf });
    const [updated] = interrupts;
    if (!updated) return null;
    await this.emit(interrupts);
    await this.resources.closed(interrupts);
    await Promise.all(wake.map((runId) => this.scheduler.wake(runId)));
    return updated;
  }

  private async emit(interrupts: Interrupt[]): Promise<void> {
    await this.publish(interrupts.map(interruptEvent));
  }

  private async publish(events: NewBusEvent[]): Promise<void> {
    try {
      await this.events.publish(events);
    } catch (error) {
      this.logger.warn(`Could not publish interrupt events: ${String(error)}`);
    }
  }
}

/** The child an approval stood in front of, as its payload recorded it. */
function childCallOf(run: Run, approval: Interrupt): ToolChildCall {
  const { toolCallId, tool, input, outputSchema, nodeId, instance } = approval.payload as {
    toolCallId: string;
    tool: ChildTool;
    input: unknown;
    outputSchema: Record<string, unknown> | null;
    nodeId?: string;
    instance?: string;
  };
  return {
    run,
    frameId: approval.frameId,
    toolCallId,
    tool,
    input,
    outputSchema: outputSchema ?? undefined,
    context: nodeId !== undefined ? { nodeId, instance } : undefined,
  };
}

function toolOutcome(
  outcome: string,
  resolution: Record<string, unknown>,
):
  | { state: 'output-available'; output: unknown }
  | { state: 'output-error'; errorText: string }
  | { state: 'output-denied'; reason?: string } {
  if (outcome === 'error') {
    return { state: 'output-error', errorText: String(resolution.errorText ?? 'The tool failed.') };
  }
  if (outcome === 'denied') {
    return { state: 'output-denied', reason: typeof resolution.reason === 'string' ? resolution.reason : undefined };
  }
  return { state: 'output-available', output: resolution.output ?? null };
}

/**
 * What the parent model sees of a finished sub-agent: its final text when it
 * has one, otherwise the structured output. The full child transcript stays
 * in the child's conversation, referenced by id, rather than being pasted
 * into the parent's context.
 */
function subRunToolOutput(output: unknown): unknown {
  if (output && typeof output === 'object' && !Array.isArray(output)) {
    const record = output as Record<string, unknown>;
    if (record.structured !== undefined) return record.structured;
    if (typeof record.text === 'string') return record.text;
  }
  return output ?? null;
}

/** A tool result's metric label: the caller writes `outcome`, so anything unexpected is `other`. */
function toolDisposition(resolution: Record<string, unknown>): 'success' | 'error' | 'denied' | 'retry' | 'other' {
  if (resolution.retry !== undefined) return 'retry';
  const outcome = resolution.outcome ?? 'success';
  return outcome === 'success' || outcome === 'error' || outcome === 'denied' ? outcome : 'other';
}

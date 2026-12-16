import { Injectable } from '@nestjs/common';
import { FrameKeys } from '../../domain/frame.js';
import { InterruptKeys } from '../../domain/interrupt.js';
import { StepKinds, needsAttempt, type RunState, type Step, type StepContext, type StepExecutor, type StepOutcome } from '../../domain/orchestrator.js';
import { InterruptService } from '../interrupt.service.js';

export interface ToolApprovedStepInput {
  /** The `tool_call` to hand out, or the `sub_run` whose child to start. */
  interruptId: string;
  /** The call goes to a tool queue, so the step hands it out. */
  queued?: boolean;
}

/**
 * Claims an approved call's resources, then lets it go: a step of its own,
 * keyed by the call, so nothing is held while a person decides and the call
 * queues behind whoever is waiting on the tool's keys once they have, as a
 * new call would. Approving many at once paces them; it does not let them
 * all out together.
 */
@Injectable()
export class ToolApprovedExecutor implements StepExecutor {
  readonly kind = StepKinds.toolApproved;

  constructor(private readonly interrupts: InterruptService) {}

  handsOut(step: Step): boolean {
    return (step.input as ToolApprovedStepInput).queued === true;
  }

  async execute(step: Step, context: StepContext): Promise<StepOutcome> {
    const { interruptId } = step.input as ToolApprovedStepInput;
    const { reservation } = context;
    const out = await this.interrupts.handOutApproved(interruptId, reservation?.id ?? null);
    if (out === 'held') return { output: { interruptId }, held: reservation !== null };
    // The child finished before it could take the reservation: it ran, so its keys settle at their estimate.
    if (out === 'closed') return { output: { interruptId } };
    // Nothing went out (cancelled meanwhile): nothing was used.
    return { output: { interruptId }, usage: Object.fromEntries((reservation?.claims ?? []).map((claim) => [claim.meter, 0])) };
  }
}

/**
 * A step for every approved call still waiting on its resources: a
 * `tool_call` whose approval came through but is not out yet, or a
 * `sub_run` opened for an approved child that has not started.
 */
export function toolApprovals(state: RunState): Step[] {
  const steps: Step[] = [];
  for (const interrupt of state.interrupts) {
    if (interrupt.status !== 'open' || !approvedAndWaiting(state, interrupt)) continue;
    const key = FrameKeys.approved(interrupt.key);
    const frame = state.frames.find((candidate) => candidate.key === key);
    if (frame && !needsAttempt(frame, state)) continue;
    steps.push({
      key,
      kind: StepKinds.toolApproved,
      input: { interruptId: interrupt.id, queued: typeof interrupt.payload.queue === 'string' } satisfies ToolApprovedStepInput,
      claims: interrupt.heldClaims,
    });
  }
  return steps;
}

function approvedAndWaiting(state: RunState, interrupt: RunState['interrupts'][number]): boolean {
  if (interrupt.kind === 'sub_run') return interrupt.payload.awaitingAdmission === true;
  if (interrupt.kind !== 'tool_call' || interrupt.payload.awaitingApproval !== true) return false;
  const approval = state.interrupts.find((candidate) => candidate.key === InterruptKeys.approval(String(interrupt.payload.toolCallId)));
  return approval?.status === 'resolved' && approval.resolution?.approved === true;
}

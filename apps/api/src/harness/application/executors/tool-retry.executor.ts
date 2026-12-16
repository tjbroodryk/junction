import { Injectable } from '@nestjs/common';
import { StepKinds, needsAttempt, type RunState, type Step, type StepContext, type StepExecutor, type StepOutcome } from '../../domain/orchestrator.js';
import { FrameKeys } from '../../domain/frame.js';
import { InterruptService } from '../interrupt.service.js';

export interface ToolRetryStepInput {
  interruptId: string;
  /** The call goes to a tool queue, so the step hands it out. */
  queued?: boolean;
}

/**
 * Hands a retried tool call out again. A step of its own, keyed by the call
 * and the attempt, so that the call's resources are asked for afresh: the
 * next attempt queues behind whoever is waiting on the tool's keys, exactly
 * as a new call would, and holds what it is granted until its result.
 */
@Injectable()
export class ToolRetryExecutor implements StepExecutor {
  readonly kind = StepKinds.toolRetry;

  constructor(private readonly interrupts: InterruptService) {}

  handsOut(step: Step): boolean {
    return (step.input as ToolRetryStepInput).queued === true;
  }

  async execute(step: Step, context: StepContext): Promise<StepOutcome> {
    const { interruptId } = step.input as ToolRetryStepInput;
    const { reservation } = context;
    const handedOut = await this.interrupts.handOutRetry(interruptId, reservation?.id ?? null);
    if (handedOut) return { output: { interruptId }, held: reservation !== null };
    // Not handed out (resolved or cancelled meanwhile): nothing was used.
    return { output: { interruptId }, usage: Object.fromEntries((reservation?.claims ?? []).map((claim) => [claim.meter, 0])) };
  }
}

/** A step for every tool call whose retry backoff is up and that has not been handed out again yet. */
export function toolRetries(state: RunState): Step[] {
  const steps: Step[] = [];
  for (const interrupt of state.interrupts) {
    if (interrupt.status !== 'open' || interrupt.kind !== 'tool_call' || interrupt.payload.awaitingRetry !== true) continue;
    const retryAt = new Date(String(interrupt.payload.retryAt));
    if (retryAt.getTime() > state.now.getTime()) continue;
    const key = FrameKeys.retry(interrupt.key, String(interrupt.payload.attempt));
    const frame = state.frames.find((candidate) => candidate.key === key);
    if (frame && !needsAttempt(frame, state)) continue;
    steps.push({
      key,
      kind: StepKinds.toolRetry,
      input: { interruptId: interrupt.id, queued: typeof interrupt.payload.queue === 'string' },
      claims: interrupt.heldClaims,
    });
  }
  return steps;
}

/**
 * Backoffs still to run out, for parking. One already up has been handed
 * out, or is queued for its resources, and the drain wakes the run for it.
 */
export function retryTimes(state: RunState): Date[] {
  return state.interrupts
    .filter((interrupt) => interrupt.status === 'open' && interrupt.payload.awaitingRetry === true)
    .map((interrupt) => new Date(String(interrupt.payload.retryAt)))
    .filter((at) => at.getTime() > state.now.getTime());
}

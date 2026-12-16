import type { AgentDefinition, WorkflowDefinition } from '@junction/shared/v1';
import { FrameKeys } from '../../domain/frame.js';
import { StepKinds, needsAttempt, type RunState, type Step, type StepContext, type StepExecutor, type StepOutcome } from '../../domain/orchestrator.js';
import { declaredClaims } from '../../domain/resources.js';

/**
 * A run's own claims: a workflow's or an agent's `resources`, taken before
 * its first step and held until the run finishes, for a cap like "five of
 * these at once" or a per-customer key.
 * The claims ride on the step, so this does nothing but keep what the gate
 * granted, recorded on the frame for finalising to give back.
 */
export class AdmitExecutor implements StepExecutor {
  readonly kind = StepKinds.admit;

  async execute(_step: Step, context: StepContext): Promise<StepOutcome> {
    return { output: context.reservation, held: true };
  }
}

/**
 * What admission needs next: nothing (no claims, or already admitted), the
 * step that asks, a wait, or the frame that failed asking.
 */
export function admission(state: RunState): { type: 'none' } | { type: 'execute'; step: Step } | { type: 'wait' } | { type: 'fail'; frame: RunState['frames'][number] } {
  const { run } = state;
  if (run.processKind !== 'workflow' && run.processKind !== 'agent') return { type: 'none' };
  const claims = declaredClaims(run.tenantId, (run.definition as WorkflowDefinition | AgentDefinition).resources);
  if (claims.length === 0) return { type: 'none' };
  const frame = state.frames.find((candidate) => candidate.key === FrameKeys.admit());
  if (frame?.status === 'completed') return { type: 'none' };
  if (frame?.status === 'failed') return { type: 'fail', frame };
  if (frame && !needsAttempt(frame, state)) return { type: 'wait' };
  return { type: 'execute', step: { key: FrameKeys.admit(), kind: StepKinds.admit, input: null, claims } };
}

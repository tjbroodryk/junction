import type { ToolProcessDefinition } from '@junction/shared/v1';
import { ErrorKinds } from '../../domain/errors.js';
import { FrameKeys } from '../../domain/frame.js';
import { StepKinds, frameFor, interruptsFor, needsAttempt, type Orchestrator, type Plan, type RunState } from '../../domain/orchestrator.js';
import type { DispatchStepInput } from '../executors/dispatch.executor.js';

/**
 * One caller-executed tool. The smallest process there is: dispatch the call
 * as an interrupt, wait for its resolution, finish with it. Exists so a workflow
 * or a webhook can run "a tool" with the same cancellation, approval and
 * retry story as everything else.
 */
export class ToolOrchestrator implements Orchestrator {
  plan(state: RunState): Plan {
    const definition = state.run.definition as ToolProcessDefinition;
    const key = FrameKeys.toolRun();
    const frame = frameFor(state, key);

    if (!frame || needsAttempt(frame, state)) {
      const input: DispatchStepInput = {
        turn: 0,
        toolCalls: [{ toolCallId: `${state.run.id}:tool`, toolName: definition.tool.name, input: state.run.input }],
      };
      return { type: 'execute', steps: [{ key, kind: StepKinds.dispatch, input }] };
    }
    if (frame.status === 'failed') {
      return { type: 'fail', error: frame.error ?? { kind: ErrorKinds.Unknown, message: 'dispatch failed', terminal: true } };
    }
    if (frame.status !== 'completed') return { type: 'wait' };

    const interrupts = interruptsFor(state, frame.id);
    if (interrupts.some((interrupt) => interrupt.status === 'open')) return { type: 'wait' };

    const toolCall = interrupts.find((interrupt) => interrupt.kind === 'tool_call');
    const resolution = toolCall?.resolution ?? null;
    if (!resolution) {
      // The dispatch resolved it on the spot — the input failed the tool's
      // schema — and there is no model here to correct it.
      const immediate = (frame.output as { immediate?: { errorText: string }[] } | null)?.immediate ?? [];
      return {
        type: 'fail',
        error: { kind: ErrorKinds.ToolInputInvalid, message: immediate[0]?.errorText ?? 'The tool call could not be dispatched.', terminal: true },
      };
    }
    if (resolution.outcome === 'error' || resolution.outcome === 'denied') {
      return {
        type: 'fail',
        error: {
          kind: resolution.outcome === 'denied' ? ErrorKinds.ToolDenied : ErrorKinds.ToolError,
          message: String(resolution.errorText ?? resolution.reason ?? 'The tool did not succeed.'),
          terminal: true,
        },
      };
    }
    return { type: 'complete', output: resolution.output ?? null };
  }
}

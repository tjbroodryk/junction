import { Inject, Injectable } from '@nestjs/common';
import type { AgentDefinition, DirectToolDefinition, ToolDefinition, ToolProcessDefinition } from '@junction/shared/v1';
import { Metrics } from '../../../observability/metrics.js';
import type { RequestedToolCall } from '../../domain/llm.js';
import { mergeClaims, toolResourceClaims, type ResourceClaim } from '../../domain/resources.js';
import { queueFor } from '../../domain/tool-queue.js';
import { StepKinds, type Step, type StepContext, type StepExecutor, type StepOutcome } from '../../domain/orchestrator.js';
import type { Run } from '../../domain/run.js';
import { TRANSCRIPT_STORE, type TranscriptStore } from '../ports.js';
import { requiresApproval } from '../../domain/approval.js';
import { ToolInvoker } from '../tool-invoker.js';

export interface DispatchStepInput {
  turn: number;
  toolCalls: RequestedToolCall[];
  /** Tools the turn's context offered and the model called, as the turn recorded them: not in the definition. */
  tools?: DirectToolDefinition[];
}

export interface DispatchStepOutput {
  interruptIds: string[];
  /** Calls resolved on the spot: an unknown tool, an input that failed its schema. */
  immediate: { toolCallId: string; errorText: string }[];
}

/**
 * Hands a model's tool calls to the `ToolInvoker`.
 *
 * A call the model got wrong — a tool that does not exist, an input the
 * schema refuses — is resolved immediately with an error the model will read
 * on its next turn, because that is a mistake the model can correct and
 * nobody else can. Everything else is invoked, keyed by the tool call id, so
 * a retry of this frame after a crash re-finds what the first attempt made.
 */
@Injectable()
export class DispatchExecutor implements StepExecutor {
  readonly kind = StepKinds.dispatch;

  constructor(
    private readonly invoker: ToolInvoker,
    @Inject(TRANSCRIPT_STORE) private readonly transcript: TranscriptStore,
  ) {}

  /**
   * Every called tool's declared resources, in one reservation the calls
   * then share. Not a call that needs approval: it claims once approved, in
   * a `tool.approved` step of its own, so nothing is held while a person decides.
   */
  async claims(step: Step, { run }: Pick<StepContext, 'run'>): Promise<ResourceClaim[]> {
    return mergeClaims(claiming(run, step.input as DispatchStepInput).flatMap((tool) => toolResourceClaims(run.tenantId, tool, queueFor(run, tool))));
  }

  /** Every call goes to a worker queue. One the caller runs goes out with the step, so the step paces them all. */
  handsOut(step: Step, { run }: Pick<StepContext, 'run'>): boolean {
    const called = claiming(run, step.input as DispatchStepInput);
    return called.length > 0 && called.every((tool) => queueFor(run, tool) !== null);
  }

  async execute(step: Step, context: StepContext): Promise<StepOutcome> {
    const input = step.input as DispatchStepInput;
    const { run, frame, reservation } = context;
    const definition = run.definition as AgentDefinition | ToolProcessDefinition;
    const tools = toolsOf(definition, input);

    const output: DispatchStepOutput = { interruptIds: [], immediate: [] };
    let held = false;
    // The turn's calls share one reservation. With one call taking a share, it is that call's alone.
    const holders = input.toolCalls.filter((call) => {
      const tool = tools.find((candidate) => candidate.name === call.toolName);
      return (
        tool !== undefined &&
        !requiresApproval(definition.approval, tool.name, run.approvals) &&
        toolResourceClaims(run.tenantId, tool, queueFor(run, tool)).length > 0 &&
        this.invoker.problems(tool, call.input).length === 0
      );
    }).length;

    for (const [ordinal, call] of input.toolCalls.entries()) {
      const tool = tools.find((candidate) => candidate.name === call.toolName);
      if (!tool) {
        const known = tools.map((candidate) => candidate.name).join(', ') || 'none';
        await this.resolveNow(run, call, output, `Unknown tool "${call.toolName}". Available tools: ${known}.`);
        Metrics.ToolCallsRequested.inc({ outcome: 'unknown_tool' });
        continue;
      }

      const problems = this.invoker.problems(tool, call.input);
      if (problems.length > 0) {
        await this.resolveNow(run, call, output, `Invalid input for "${call.toolName}": ${problems.join('; ')}. Fix the input and call it again.`);
        Metrics.ToolCallsRequested.inc({ outcome: 'invalid_input' });
        continue;
      }

      const claims = toolResourceClaims(run.tenantId, tool, queueFor(run, tool));
      const gated = requiresApproval(definition.approval, tool.name, run.approvals);
      const hold =
        !gated && reservation && claims.length > 0 ? { reservationId: reservation.id, heldClaims: claims, ...(holders === 1 ? { soleHolder: true as const } : {}) } : undefined;
      const invoked = await this.invoker.invoke({
        run,
        frameId: frame.id,
        toolCallId: call.toolCallId,
        tool,
        input: call.input,
        approval: definition.approval,
        ordinal,
        turn: input.turn,
        hold,
        ...(gated ? { claims } : {}),
      });
      output.interruptIds.push(...invoked.interruptIds);
      held ||= invoked.held;
      Metrics.ToolCallsRequested.inc({ outcome: 'dispatched' });
      // From the step opening to the call going out: what the gate (and any queue for its keys) added.
      Metrics.ToolDispatchDelay.observe({ outcome: 'dispatched' }, (context.now().getTime() - frame.startedAt.getTime()) / 1_000);
    }

    // A call resolved on the spot, or put behind an approval as it was
    // written, holds nothing; its share settles at zero with the rest when
    // the last call that did run closes, or now, when none does.
    if (!held && reservation) return { output, usage: Object.fromEntries(reservation.claims.map((claim) => [claim.meter, 0])) };
    return { output, held };
  }

  private async resolveNow(run: Run, call: RequestedToolCall, output: DispatchStepOutput, errorText: string): Promise<void> {
    if (run.conversationId) {
      await this.transcript.applyToolOutcome(run.conversationId, call.toolCallId, { state: 'output-error', errorText });
    }
    output.immediate.push({ toolCallId: call.toolCallId, errorText });
  }
}

/** The called tools that claim with the step: known, and not waiting on an approval. An unknown tool is resolved without a call; it costs nothing. */
function claiming(run: Run, input: DispatchStepInput): ToolDefinition[] {
  const definition = run.definition as AgentDefinition | ToolProcessDefinition;
  const tools = toolsOf(definition, input);
  return input.toolCalls.flatMap((call) => tools.filter((tool) => tool.name === call.toolName && !requiresApproval(definition.approval, tool.name, run.approvals)));
}

/** The definition's tools, and the ones the turn's context offered: recorded on the turn, so a retry hands out the same. */
function toolsOf(definition: AgentDefinition | ToolProcessDefinition, input: DispatchStepInput): ToolDefinition[] {
  if (definition.kind === 'tool') return [definition.tool];
  return [...(definition.tools ?? []), ...(input.tools ?? [])];
}

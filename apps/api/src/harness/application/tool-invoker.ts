import { Inject, Injectable } from '@nestjs/common';
import type { ApprovalPolicy, ToolDefinition } from '@junction/shared/v1';
import { requiresApproval } from '../domain/approval.js';
import { InterruptKeys, type Interrupt, type InterruptHold, type NewInterrupt, type OfferedCall } from '../domain/interrupt.js';
import { validate } from '../domain/json.js';
import type { ResourceClaim } from '../domain/resources.js';
import type { Run } from '../domain/run.js';
import { queueFor } from '../domain/tool-queue.js';
import { toolInputSchema } from '../domain/tools.js';
import { startToolChild } from './tool-children.js';
import { ToolHandOuts } from './tool-hand-outs.js';
import {
  CHILD_RUN_STARTER,
  InterruptService,
  TOOL_CALL_LEDGER,
  type ChildRunStarter,
  type ToolCallLedger,
} from './interrupt.service.js';

/** One invocation of a tool by an orchestrator. */
export interface ToolCall {
  run: Run;
  frameId: string;
  /**
   * Unique within the run: a model's tool call id, or a workflow node's
   * instance. Keys every interrupt the call opens and the id of its child run,
   * so a retried dispatch re-finds what the first attempt made.
   */
  toolCallId: string;
  tool: ToolDefinition;
  input: unknown;
  approval?: ApprovalPolicy;
  /** Position among the turn's calls, for the tool-call ledger. */
  ordinal: number;
  turn?: number;
  /** Carried on the interrupts for the orchestrator to read back: a node id and instance. */
  context?: Record<string, unknown>;
  /** The calling workflow node's output schema, for an agent that declares none. */
  outputSchema?: Record<string, unknown>;
  /** When the call expires if nobody has resolved it: a node's `policy.timeoutMs`. */
  dueAt?: Date | null;
  /** The step's reservation and this call's share of it, held by the interrupts the call opens. */
  hold?: InterruptHold;
  /**
   * A call that needs approval claims nothing until approved: these are its
   * claims, recorded on it for the `tool.approved` step to ask for. The
   * caller works out `requiresApproval` before admission and passes these
   * rather than a `hold`.
   */
  claims?: ResourceClaim[];
}

export interface Invoked {
  interruptIds: string[];
  /** The interrupt whose resolution is the call's result, or the approval in front of it. */
  primaryId: string;
  /** Whether the call holds its share of the step's reservation; not when it ended up behind an approval. */
  held: boolean;
}

/**
 * Invokes any tool, for any orchestrator.
 *
 * A direct tool becomes a `tool_call` the caller resolves. An agent or
 * workflow tool becomes a child run under a `sub_run`, resolved when the
 * child finishes. Either may sit behind an `approval` first. Whether bad input
 * is the model's mistake to correct or the definition's to fail on is the
 * caller's call, so `problems` is separate from `invoke`.
 */
@Injectable()
export class ToolInvoker {
  constructor(
    private readonly interrupts: InterruptService,
    @Inject(CHILD_RUN_STARTER) private readonly children: ChildRunStarter,
    @Inject(TOOL_CALL_LEDGER) private readonly ledger: ToolCallLedger,
    private readonly handOuts: ToolHandOuts,
  ) {}

  problems(tool: ToolDefinition, input: unknown): string[] {
    return validate(toolInputSchema(tool), input).map((problem) => `${problem.path} ${problem.message}`);
  }

  async invoke(call: ToolCall): Promise<Invoked> {
    const needsApproval = requiresApproval(call.approval, call.tool.name, call.run.approvals);
    if (call.tool.type === 'direct') return this.direct(call, needsApproval);

    if (needsApproval) {
      const approval = await this.open(call, {
        kind: 'approval',
        key: InterruptKeys.approval(call.toolCallId),
        payload: {
          subject: 'sub_run',
          toolCallId: call.toolCallId,
          toolName: call.tool.name,
          input: call.input,
          tool: call.tool,
          outputSchema: call.outputSchema ?? null,
          ...call.context,
        },
        ...(call.claims?.length ? { claims: call.claims } : {}),
      });
      return { interruptIds: [approval.id], primaryId: approval.id, held: false };
    }

    const subRun = await startToolChild((inputs) => this.interrupts.open(inputs), this.children, { ...call, tool: call.tool });
    return { interruptIds: [subRun.id], primaryId: subRun.id, held: call.hold !== undefined };
  }

  private async direct(call: ToolCall, needsApproval: boolean): Promise<Invoked> {
    const queue = queueFor(call.run, call.tool);
    // Opened and, on a queue, offered to its workers in the same write.
    const { interrupt: toolCall, offered } = await this.openOffering(call, {
      kind: 'tool_call',
      key: InterruptKeys.toolCall(call.toolCallId),
      dueAt: call.dueAt ?? null,
      payload: {
        toolCallId: call.toolCallId,
        toolName: call.tool.name,
        input: call.input,
        awaitingApproval: needsApproval,
        // So resolving it needs no read of the run: null, a workflow's, has no transcript or ledger row to write.
        conversationId: call.run.conversationId,
        ...(queue ? { queue } : {}),
        ...(call.turn !== undefined ? { turn: call.turn } : {}),
        ...call.context,
      },
      ...(needsApproval ? (call.claims?.length ? { claims: call.claims } : {}) : call.hold ? { hold: call.hold } : {}),
    });
    // As written, not as decided: the insert checks the root's overrides
    // again and may have put it behind an approval after all, letting go of
    // its share. A retried dispatch gets the first attempt's call back, and
    // keeps its decision.
    const awaiting = toolCall.payload.awaitingApproval === true;
    await this.ledger.record({
      tenantId: call.run.tenantId,
      conversationId: call.run.conversationId,
      runId: call.run.id,
      frameId: call.frameId,
      interruptId: toolCall.id,
      toolCallId: call.toolCallId,
      toolName: call.tool.name,
      ordinal: call.ordinal,
      input: call.input,
      awaitingApproval: awaiting,
    });
    // On a queue: up for a worker now, or once approved.
    await this.handOuts.offer([toolCall], offered);
    const held = toolCall.reservationId !== null;
    if (!awaiting) return { interruptIds: [toolCall.id], primaryId: toolCall.id, held };

    const approval = await this.open(call, {
      kind: 'approval',
      key: InterruptKeys.approval(call.toolCallId),
      payload: { subject: 'tool_call', toolCallId: call.toolCallId, toolName: call.tool.name, input: call.input },
    });
    return { interruptIds: [toolCall.id, approval.id], primaryId: toolCall.id, held };
  }

  private async openOffering(call: ToolCall, interrupt: Pick<NewInterrupt, 'kind' | 'key' | 'payload' | 'dueAt' | 'hold' | 'claims'>): Promise<{ interrupt: Interrupt; offered: OfferedCall[] }> {
    const leaseMs = this.handOuts.handOutOnOpen();
    const { interrupts, offered } = await this.interrupts.openOffering([
      {
        runId: call.run.id,
        rootRunId: call.run.rootRunId,
        tenantId: call.run.tenantId,
        frameId: call.frameId,
        priority: call.run.priority,
        ...(leaseMs === undefined ? {} : { leaseMs }),
        ...interrupt,
      },
    ]);
    const [opened] = interrupts;
    if (!opened) throw new Error(`${interrupt.kind} interrupt ${interrupt.key} was not opened`);
    return { interrupt: opened, offered };
  }

  private async open(call: ToolCall, interrupt: Pick<NewInterrupt, 'kind' | 'key' | 'payload' | 'dueAt' | 'hold' | 'claims'>): Promise<Interrupt> {
    const [opened] = await this.interrupts.open([
      { runId: call.run.id, rootRunId: call.run.rootRunId, tenantId: call.run.tenantId, frameId: call.frameId, ...interrupt },
    ]);
    if (!opened) throw new Error(`${interrupt.kind} interrupt ${interrupt.key} was not opened`);
    return opened;
  }
}

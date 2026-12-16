import { Inject, Injectable } from '@nestjs/common';
import type { AgentToolDefinition, CollectNode, DedupeNode, HumanInputNode, LlmNode, ToolNode, WaitEventNode, WorkflowDefinition, WorkflowNode } from '@junction/shared/v1';
import { NotFound } from '../../../kernel/index.js';
import { dedupeWindow } from '../../domain/dedupe-window.js';
import { CollectionService } from '../collections.js';
import { DEDUPE_STORE, type DedupeStore } from '../dedupe.js';
import { ErrorKinds, HarnessError } from '../../domain/errors.js';
import { nodeApproval, requiresApproval } from '../../domain/approval.js';
import { InterruptKeys } from '../../domain/interrupt.js';
import type { Run } from '../../domain/run.js';
import { StepKinds, type Step, type StepContext, type StepExecutor, type StepOutcome } from '../../domain/orchestrator.js';
import { mergeClaims, toolResourceClaims, type ResourceClaim } from '../../domain/resources.js';
import { queueFor } from '../../domain/tool-queue.js';
import { InterruptService } from '../interrupt.service.js';
import { ToolInvoker } from '../tool-invoker.js';

/**
 * What every workflow node step takes. The orchestrator has already evaluated
 * the node's expressions, so `args` is exactly what the node consumes and the
 * frame records it.
 */
export interface NodeStepInput {
  nodeId: string;
  /** The node's place in the run: `classify`, `score[3]/relevance`, `route/case:0/investigate`. */
  path: string;
  node: WorkflowNode;
  args: Record<string, unknown>;
  /** A tool node behind an approval: its declared `resources`, claimed with the call once approved rather than with the step. */
  claims?: ResourceClaim[];
}

/**
 * What a node frame records. The orchestrator reads this and the frame's
 * interrupts, nothing else, to decide whether a node is done and what it
 * produced.
 */
export type NodeStepOutput =
  | { kind: 'value'; value: unknown }
  | { kind: 'interrupt'; interruptId: string }
  /** A guard or a dedupe: whether the nodes it guards may run. */
  | { kind: 'guard'; passed: boolean }
  /** A branch: the case it took, `else`, or null when nothing matched. */
  | { kind: 'branch'; taken: number | 'else' | null }
  /** A map: its items, so the instances can be planned against them. */
  | { kind: 'map'; items: unknown[] }
  /** A repeat: what its first iteration sees as the previous output. */
  | { kind: 'repeat'; initial: unknown };

/** The workflow a node belongs to, for what its nodes inherit. */
function workflowOf(context: StepContext): Partial<WorkflowDefinition> {
  return context.run.definition.kind === 'workflow' ? context.run.definition : {};
}

function value(value: unknown): StepOutcome {
  return { output: { kind: 'value', value } satisfies NodeStepOutput };
}

function parked(interruptId: string): StepOutcome {
  return { output: { kind: 'interrupt', interruptId } satisfies NodeStepOutput };
}

function input<N extends WorkflowNode>(step: Step): NodeStepInput & { node: N } {
  return step.input as NodeStepInput & { node: N };
}

function dueAt(node: WorkflowNode, context: StepContext): Date | null {
  return node.policy?.timeoutMs ? new Date(context.now().getTime() + node.policy.timeoutMs) : null;
}

/** A tool node whose call waits on an approval, and so claims nothing until approved. */
function gated(node: ToolNode, run: Run): boolean {
  return requiresApproval(nodeApproval(node), node.tool.name, run.approvals);
}

/** A value node: the evaluated value is the output. */
@Injectable()
export class ValueNodeExecutor implements StepExecutor {
  readonly kind = 'workflow.value';
  async execute(step: Step): Promise<StepOutcome> {
    return value(input(step).args.value);
  }
}

/** Records a decision the orchestrator made: a guard's verdict, a branch's case, a map's items. */
@Injectable()
export class GuardNodeExecutor implements StepExecutor {
  readonly kind = 'workflow.guard';
  async execute(step: Step): Promise<StepOutcome> {
    return { output: { kind: 'guard', passed: input(step).args.passed === true } satisfies NodeStepOutput };
  }
}

@Injectable()
export class BranchNodeExecutor implements StepExecutor {
  readonly kind = 'workflow.branch';
  async execute(step: Step): Promise<StepOutcome> {
    const taken = input(step).args.taken as number | 'else' | null;
    return { output: { kind: 'branch', taken } satisfies NodeStepOutput };
  }
}

@Injectable()
export class MapNodeExecutor implements StepExecutor {
  readonly kind = 'workflow.map';
  async execute(step: Step): Promise<StepOutcome> {
    return { output: { kind: 'map', items: input(step).args.items as unknown[] } satisfies NodeStepOutput };
  }
}

@Injectable()
export class RepeatNodeExecutor implements StepExecutor {
  readonly kind = 'workflow.repeat';
  async execute(step: Step): Promise<StepOutcome> {
    return { output: { kind: 'repeat', initial: input(step).args.initial ?? null } satisfies NodeStepOutput };
  }
}

/**
 * The start of one repeat iteration. The harness has claimed the node's
 * `resources` before this runs; what is left is the interval: parked on a
 * timer until `dueAt`, or started now. Either way the output says when.
 */
@Injectable()
export class RepeatStartExecutor implements StepExecutor {
  readonly kind = StepKinds.repeatStart;
  constructor(private readonly interrupts: InterruptService) {}

  async execute(step: Step, context: StepContext): Promise<StepOutcome> {
    const { node, args, path } = input(step);
    const due = typeof args.dueAt === 'string' ? new Date(args.dueAt) : null;
    if (due && due.getTime() > context.now().getTime()) {
      return parked(await openFor(this.interrupts, context, 'timer', InterruptKeys.timer(path), { reason: `repeat ${node.id}`, nodeId: node.id, path }, due));
    }
    return value({ firedAt: context.now().toISOString() });
  }
}

@Injectable()
export class RepeatUntilExecutor implements StepExecutor {
  readonly kind = StepKinds.repeatUntil;
  async execute(step: Step): Promise<StepOutcome> {
    return value(input(step).args.stop === true);
  }
}

/**
 * An expression that failed when the node was planned. Recorded as the
 * node's failure, so `onError: 'continue'` applies to it like any other.
 */
@Injectable()
export class ExpressionErrorExecutor implements StepExecutor {
  readonly kind = 'workflow.expression_error';
  async execute(step: Step): Promise<StepOutcome> {
    throw HarnessError.terminal(ErrorKinds.ExpressionFailed, String(input(step).args.message));
  }
}

/** One model call: the prompt is the only user message, and there are no tools. */
@Injectable()
export class LlmNodeExecutor implements StepExecutor {
  readonly kind = 'workflow.llm';
  constructor(private readonly invoker: ToolInvoker) {}

  /**
   * Starts the node as a child agent run, through the same path an agent
   * tool takes, so it gets everything an agent run started on its own gets:
   * a conversation and its compaction, the tool loop, approvals, the extract
   * pass, failover and metering. The node's `resources` are held for the
   * child's life, as a tool node's are for its call.
   */
  async execute(step: Step, context: StepContext): Promise<StepOutcome> {
    const { node, args, path } = input<LlmNode>(step);
    const agent: AgentToolDefinition = {
      type: 'agent',
      name: node.id,
      agent: {
        name: `${context.run.processName}.${node.id}`,
        model: node.model,
        ...((node.plugins ?? workflowOf(context).plugins) ? { plugins: node.plugins ?? workflowOf(context).plugins } : {}),
        ...(typeof args.system === 'string' ? { system: args.system } : {}),
        ...(node.tools ? { tools: node.tools } : {}),
        ...(node.settings ? { settings: node.settings } : {}),
        ...(node.approval ? { approval: node.approval } : {}),
        ...(node.maxTurns !== undefined ? { maxTurns: node.maxTurns } : {}),
        ...(node.outputSchema ? { outputSchema: node.outputSchema } : {}),
        ...(step.retry ? { retry: step.retry } : {}),
        ...(node.compaction !== undefined ? { compaction: node.compaction } : {}),
        ...(node.context ? { context: node.context } : {}),
      },
    };
    const prompt = typeof args.prompt === 'string' ? args.prompt : JSON.stringify(args.prompt ?? null);
    const hold = context.reservation ? { reservationId: context.reservation.id, heldClaims: context.reservation.claims } : undefined;
    const invoked = await this.invoker.invoke({
      run: context.run,
      frameId: context.frame.id,
      toolCallId: `${context.run.id}:${path}`,
      tool: agent,
      input: { prompt },
      ordinal: 0,
      context: { nodeId: node.id, path },
      dueAt: dueAt(node, context),
      hold,
    });
    return { ...parked(invoked.primaryId), held: hold !== undefined };
  }
}

/**
 * Any tool, through the same `ToolInvoker` a model's tool calls use. Input
 * the tool refuses is the definition's mistake, with no model to correct it,
 * so it fails the node.
 */
@Injectable()
export class ToolNodeExecutor implements StepExecutor {
  readonly kind = 'workflow.tool';
  constructor(private readonly invoker: ToolInvoker) {}

  /** Nothing for a node behind an approval: it claims once approved, in a `tool.approved` step. */
  async claims(step: Step, { run }: Pick<StepContext, 'run'>): Promise<ResourceClaim[]> {
    const { node } = input<ToolNode>(step);
    if (gated(node, run)) return [];
    return toolResourceClaims(run.tenantId, node.tool, queueFor(run, node.tool));
  }

  handsOut(step: Step, { run }: Pick<StepContext, 'run'>): boolean {
    return queueFor(run, input<ToolNode>(step).node.tool) !== null;
  }

  async execute(step: Step, context: StepContext): Promise<StepOutcome> {
    const { node, args, path, claims } = input<ToolNode>(step);
    const problems = this.invoker.problems(node.tool, args.args);
    if (problems.length > 0) {
      throw HarnessError.terminal(ErrorKinds.WorkflowInvalid, `tool node "${node.id}": its args do not match the tool's schema: ${problems.join('; ')}`);
    }
    // The whole reservation, the node's own `resources` with the tool's, is
    // held for as long as the call is out, by this call alone.
    const behind = gated(node, context.run);
    const hold = !behind && context.reservation ? { reservationId: context.reservation.id, heldClaims: context.reservation.claims, soleHolder: true as const } : undefined;
    const invoked = await this.invoker.invoke({
      run: context.run,
      frameId: context.frame.id,
      toolCallId: `${context.run.id}:${path}`,
      tool: node.tool,
      input: args.args,
      approval: nodeApproval(node),
      ordinal: 0,
      context: { nodeId: node.id, path },
      dueAt: dueAt(node, context),
      hold,
      ...(behind ? { claims: mergeClaims([...toolResourceClaims(context.run.tenantId, node.tool, queueFor(context.run, node.tool)), ...(claims ?? [])]) } : {}),
    });
    // Put behind an approval as it was written: nothing ran, nothing was used.
    if (!invoked.held && context.reservation) return { ...parked(invoked.primaryId), usage: Object.fromEntries(context.reservation.claims.map((claim) => [claim.meter, 0])) };
    return { ...parked(invoked.primaryId), held: invoked.held };
  }
}

/** Asks a person. The answer is the node's output. */
@Injectable()
export class HumanInputNodeExecutor implements StepExecutor {
  readonly kind = 'workflow.human_input';
  constructor(private readonly interrupts: InterruptService) {}

  async execute(step: Step, context: StepContext): Promise<StepOutcome> {
    const { node, args, path } = input<HumanInputNode>(step);
    const prompt = typeof args.prompt === 'string' ? args.prompt : JSON.stringify(args.prompt ?? null);
    const payload = { prompt, nodeId: node.id, path, schema: node.outputSchema ?? null };
    return parked(await openFor(this.interrupts, context, 'human_input', InterruptKeys.humanInput(path), payload, dueAt(node, context)));
  }
}

/** Sleeps, durably: a timer the harness resolves when it is due. */
@Injectable()
export class WaitNodeExecutor implements StepExecutor {
  readonly kind = 'workflow.wait';
  constructor(private readonly interrupts: InterruptService) {}

  async execute(step: Step, context: StepContext): Promise<StepOutcome> {
    const { node, args, path } = input(step);
    const due = new Date(String(args.dueAt));
    if (Number.isNaN(due.getTime())) {
      throw HarnessError.terminal(ErrorKinds.WorkflowInvalid, `wait "${node.id}": ${JSON.stringify(args.dueAt)} is not a time`);
    }
    return parked(await openFor(this.interrupts, context, 'timer', InterruptKeys.timer(path), { reason: `wait node ${node.id}`, nodeId: node.id, path }, due));
  }
}

/** Parks until an event arrives through `POST /v1/events` or `emit_event`, and `match` holds for it. */
@Injectable()
export class WaitEventNodeExecutor implements StepExecutor {
  readonly kind = 'workflow.wait_event';
  constructor(private readonly interrupts: InterruptService) {}

  async execute(step: Step, context: StepContext): Promise<StepOutcome> {
    const { node, args, path } = input<WaitEventNode>(step);
    const payload = { event: String(args.event), match: node.match ?? null, nodeId: node.id, path };
    return parked(await openFor(this.interrupts, context, 'event', InterruptKeys.event(path), payload, dueAt(node, context)));
  }
}

/** Waits for a run group to settle: the fan-in that spans runs. */
@Injectable()
export class WaitGroupNodeExecutor implements StepExecutor {
  readonly kind = 'workflow.wait_group';
  constructor(private readonly interrupts: InterruptService) {}

  async execute(step: Step, context: StepContext): Promise<StepOutcome> {
    const { node, args, path } = input(step);
    return parked(await openFor(this.interrupts, context, 'run_group', InterruptKeys.runGroup(path), { groupKey: String(args.groupKey), nodeId: node.id, path }, null));
  }
}

/**
 * Lets one run per key per window through. The window is the run's start
 * time, not the clock now, so a retry after a boundary claims the same window.
 */
@Injectable()
export class DedupeNodeExecutor implements StepExecutor {
  readonly kind = 'workflow.dedupe';
  constructor(@Inject(DEDUPE_STORE) private readonly dedupe: DedupeStore) {}

  async execute(step: Step, context: StepContext): Promise<StepOutcome> {
    const { node, args } = input<DedupeNode>(step);
    const definition = context.run.definition as { name?: string };
    const passed = await this.dedupe.take({
      tenantId: context.run.tenantId,
      workflowName: definition.name ?? '',
      nodeId: node.id,
      key: typeof args.key === 'string' ? args.key : JSON.stringify(args.key ?? null),
      window: dedupeWindow(context.run.startedAt ?? context.run.createdAt, node.window, node.timezone),
      runId: context.run.id,
    });
    return { output: { kind: 'guard', passed } satisfies NodeStepOutput };
  }
}

/** Appends to a collection. A collection that does not exist is the definition's mistake, so it fails the node. */
@Injectable()
export class CollectNodeExecutor implements StepExecutor {
  readonly kind = 'workflow.collect';
  constructor(private readonly collections: CollectionService) {}

  async execute(step: Step, context: StepContext): Promise<StepOutcome> {
    const { node, args, path } = input<CollectNode>(step);
    try {
      await this.collections.append({ tenantId: context.run.tenantId, collection: node.collection, item: args.item ?? null, runId: context.run.id, nodePath: path });
    } catch (error) {
      if (error instanceof NotFound) throw HarnessError.terminal(ErrorKinds.WorkflowInvalid, `collect "${node.id}": there is no collection "${node.collection}"`);
      throw error;
    }
    return value(null);
  }
}

/** Delivers an event to anything waiting for it. The payload is the output. */
@Injectable()
export class EmitEventNodeExecutor implements StepExecutor {
  readonly kind = 'workflow.emit_event';
  constructor(private readonly interrupts: InterruptService) {}

  async execute(step: Step, context: StepContext): Promise<StepOutcome> {
    const { args } = input(step);
    const payload = args.payload !== null && typeof args.payload === 'object' && !Array.isArray(args.payload) ? (args.payload as Record<string, unknown>) : { value: args.payload ?? null };
    await this.interrupts.deliverEvent(context.run.tenantId, String(args.event), payload);
    return value(args.payload ?? null);
  }
}

async function openFor(
  interrupts: InterruptService,
  context: StepContext,
  kind: 'human_input' | 'timer' | 'event' | 'run_group',
  key: string,
  payload: Record<string, unknown>,
  due: Date | null,
): Promise<string> {
  const [opened] = await interrupts.open([
    { runId: context.run.id, rootRunId: context.run.rootRunId, tenantId: context.run.tenantId, frameId: context.frame.id, kind, key, payload, dueAt: due },
  ]);
  if (!opened) throw new Error(`${kind} interrupt ${key} was not opened`);
  return opened.id;
}

export const WORKFLOW_NODE_EXECUTORS = [
  ValueNodeExecutor,
  GuardNodeExecutor,
  BranchNodeExecutor,
  MapNodeExecutor,
  RepeatNodeExecutor,
  RepeatStartExecutor,
  RepeatUntilExecutor,
  ExpressionErrorExecutor,
  LlmNodeExecutor,
  ToolNodeExecutor,
  HumanInputNodeExecutor,
  WaitNodeExecutor,
  WaitEventNodeExecutor,
  WaitGroupNodeExecutor,
  EmitEventNodeExecutor,
  DedupeNodeExecutor,
  CollectNodeExecutor,
] as const;

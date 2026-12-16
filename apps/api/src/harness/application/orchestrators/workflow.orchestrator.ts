import { REPEAT_DEFAULT_AS, type BranchNode, type MapNode, type RepeatNode, type WorkflowDefinition, type WorkflowNode } from '@junction/shared/v1';
import { analyze, evaluateValue, ExpressionError, type Analysis, type BlockInfo, type EvaluationScope } from '@junction/workflow';
import { nodeApproval, requiresApproval } from '../../domain/approval.js';
import { ErrorKinds } from '../../domain/errors.js';
import { FrameKeys, type PlannedFrame, type RunError } from '../../domain/frame.js';
import type { Interrupt } from '../../domain/interrupt.js';
import { StepKinds, needsAttempt, type Orchestrator, type Plan, type RunState, type Step } from '../../domain/orchestrator.js';
import { declaredClaims } from '../../domain/resources.js';
import type { NodeStepOutput, NodeStepInput } from '../executors/workflow-node.executors.js';

/**
 * The graph decides: the workflow as a plan over recorded node frames.
 *
 * Walks blocks, not edges. A node is runnable once everything it waits for
 * in its block (what it reads, its `after`, the guards listed before it) is
 * done; its expressions are evaluated then, against the outputs already
 * recorded in this block and the blocks around it, and the step carries the
 * result. A branch plans the block it took; a map plans one instance of its
 * block per item, up to `concurrency`; a repeat plans one iteration at a
 * time until its `until` holds. Nothing here holds state between
 * plans, so a plan recomputed on any pod lands on the same steps.
 */
export class WorkflowOrchestrator implements Orchestrator {
  plan(state: RunState): Plan {
    const definition = state.run.definition as WorkflowDefinition;
    const { analysis, problems } = analyze(definition);
    if (problems.length > 0) {
      return { type: 'fail', error: { kind: ErrorKinds.WorkflowInvalid, message: problems.map((p) => `${p.path}: ${p.message}`).join('; '), terminal: true } };
    }
    const walker = new Walker(state, definition, analysis);
    const steps: Step[] = [];
    const root = analysis.blocks[0] as BlockInfo;
    const result = walker.block(root, '', {}, {}, steps);

    if (result.state === 'failed') return { type: 'fail', error: result.error };
    if (steps.length > 0) return { type: 'execute', steps };
    if (result.state === 'pending') return { type: 'wait' };
    return { type: 'complete', output: result.skipped ? null : result.output };
  }
}

type Settled = { output: unknown; error: { kind: string; message: string } | null };

type Result =
  | { state: 'done'; output: unknown; skipped: boolean }
  | { state: 'pending' }
  | { state: 'failed'; error: RunError };

/** A block's result, done with the scope its output was evaluated in: what a repeat's `until` reads. */
type BlockResult = Exclude<Result, { state: 'done' }> | { state: 'done'; output: unknown; skipped: boolean; scope: EvaluationScope };

/** One pass over the definition for one plan. */
class Walker {
  private readonly frames = new Map<string, PlannedFrame>();
  private readonly interruptsByFrame = new Map<string, Interrupt[]>();
  /**
   * Every `/`-ended prefix of every frame key: whether anything has run under
   * a path is one lookup, not a scan of every key for every map item.
   */
  private readonly startedPaths = new Set<string>();

  constructor(
    private readonly state: RunState,
    private readonly definition: WorkflowDefinition,
    private readonly analysis: Analysis,
  ) {
    for (const frame of state.frames) {
      this.frames.set(frame.key, frame);
      for (let at = frame.key.indexOf('/'); at !== -1; at = frame.key.indexOf('/', at + 1)) this.startedPaths.add(frame.key.slice(0, at + 1));
    }
    for (const interrupt of state.interrupts) {
      if (!interrupt.frameId) continue;
      const list = this.interruptsByFrame.get(interrupt.frameId);
      if (list) list.push(interrupt);
      else this.interruptsByFrame.set(interrupt.frameId, [interrupt]);
    }
  }

  /**
   * Plans a block under `prefix`. `outer` is what the enclosing blocks have
   * settled; `locals` the loop variables in scope.
   */
  block(info: BlockInfo, prefix: string, outer: Record<string, Settled>, locals: Record<string, unknown>, steps: Step[]): BlockResult {
    const members = (info.block.nodes ?? []).filter((node) => this.analysis.nodes.get(node.id)?.block === info);
    const settled: Record<string, Settled> = {};
    const guardedOff = new Set<string>();
    let stoppedBy: WorkflowNode | null = null;
    let pending = false;

    for (const node of this.topological(members)) {
      const deps = this.analysis.deps.get(node.id) ?? [];
      // A guard or dedupe that did not pass switches off every node it guards.
      if (deps.some((dep) => guardedOff.has(dep) || this.closedGuard(dep, members, settled))) {
        guardedOff.add(node.id);
        continue;
      }
      if (!deps.every((dep) => dep in settled)) {
        pending = true;
        continue;
      }

      const scope = this.scope({ ...outer, ...settled }, locals);
      const result = this.node(node, `${prefix}${node.id}`, scope, outer, settled, locals, steps);
      if (result.state === 'pending') {
        pending = true;
        continue;
      }
      if (result.state === 'failed') {
        if (node.policy?.onError === 'continue' || this.definition.defaults?.onError === 'continue') {
          settled[node.id] = { output: null, error: { kind: result.error.kind, message: result.error.message } };
          continue;
        }
        return result;
      }
      settled[node.id] = { output: result.output, error: null };
      if ((node.type === 'guard' || node.type === 'dedupe') && result.output === false) stoppedBy ??= node;
    }

    if (pending) return { state: 'pending' };
    const scope = this.scope({ ...outer, ...settled }, locals);
    try {
      if (stoppedBy) {
        const otherwise = stoppedBy.type === 'guard' ? stoppedBy.otherwise : undefined;
        if (otherwise === undefined) return { state: 'done', output: null, skipped: true, scope };
        return { state: 'done', output: evaluateValue(otherwise, scope), skipped: false, scope };
      }
      return { state: 'done', output: evaluateValue(info.block.output, scope), skipped: false, scope };
    } catch (error) {
      return { state: 'failed', error: expressionFailure(info.pointer ? `the block at ${info.pointer}` : 'the workflow output', error) };
    }
  }

  private closedGuard(id: string, members: WorkflowNode[], settled: Record<string, Settled>): boolean {
    const guard = members.find((node) => node.id === id);
    return !!guard && (guard.type === 'guard' || guard.type === 'dedupe') && settled[id]?.output === false;
  }

  /** One node at `path`: done with its output, pending, failed, or planned into `steps`. */
  private node(
    node: WorkflowNode,
    path: string,
    scope: EvaluationScope,
    outer: Record<string, Settled>,
    settled: Record<string, Settled>,
    locals: Record<string, unknown>,
    steps: Step[],
  ): Result {
    const frame = this.frames.get(key(path));
    if (!frame) {
      steps.push(this.plan(node, path, scope));
      return { state: 'pending' };
    }
    const recorded = this.recorded(node, frame);
    if (recorded.state !== 'done') {
      if (recorded.state === 'pending' && recorded.again) steps.push(this.plan(node, path, scope));
      return recorded.state === 'pending' ? { state: 'pending' } : recorded;
    }

    const output = recorded.output as NodeStepOutput | null;
    if (node.type === 'branch' && output?.kind === 'branch') {
      return this.branch(node, path, output.taken, { ...outer, ...settled }, locals, steps);
    }
    if (node.type === 'map' && output?.kind === 'map') {
      return this.map(node, path, output.items, { ...outer, ...settled }, locals, steps);
    }
    if (node.type === 'repeat' && output?.kind === 'repeat') {
      return this.repeat(node, path, output.initial, { ...outer, ...settled }, locals, steps);
    }
    if (output?.kind === 'guard') return { state: 'done', output: output.passed, skipped: false };
    return { state: 'done', output: this.valueOf(node, frame, output), skipped: false };
  }

  private branch(node: BranchNode, path: string, taken: number | 'else' | null, outer: Record<string, Settled>, locals: Record<string, unknown>, steps: Step[]): Result {
    if (taken === null) return { state: 'done', output: null, skipped: false };
    const blocks = this.analysis.childBlocks.get(node.id) ?? [];
    const segment = taken === 'else' ? 'else' : `case:${taken}`;
    const chosen = blocks.find((block) => block.segment === segment);
    if (!chosen) return { state: 'failed', error: { kind: ErrorKinds.WorkflowInvalid, message: `branch "${node.id}" took ${segment}, which it does not have`, terminal: true } };
    const result = this.block(chosen, `${path}/${segment}/`, outer, locals, steps);
    return result.state === 'done' ? { state: 'done', output: result.skipped ? null : result.output, skipped: false } : result;
  }

  private map(node: MapNode, path: string, items: unknown[], outer: Record<string, Settled>, locals: Record<string, unknown>, steps: Step[]): Result {
    const body = this.analysis.childBlocks.get(node.id)?.[0];
    if (!body) return { state: 'failed', error: { kind: ErrorKinds.WorkflowInvalid, message: `map "${node.id}" has no block`, terminal: true } };
    const outputs: unknown[] = [];
    const included: boolean[] = [];
    let running = 0;
    let pending = false;

    for (const [index, item] of items.entries()) {
      const prefix = `${path}[${index}]/`;
      const started = this.startedPaths.has(key(prefix));
      if (!started && node.concurrency !== undefined && running >= node.concurrency) {
        pending = true;
        continue;
      }
      const before = steps.length;
      const result = this.block(body, prefix, outer, { ...locals, [node.as]: item, index }, steps);
      if (result.state === 'failed') {
        if (node.onItemError === 'skip') {
          included[index] = false;
          continue;
        }
        return result;
      }
      if (result.state === 'pending') {
        pending = true;
        if (started || steps.length > before) running += 1;
        continue;
      }
      // A guard that stopped the instance drops its item from the output.
      included[index] = !result.skipped;
      outputs[index] = result.output;
    }
    if (pending) return { state: 'pending' };
    return { state: 'done', output: items.map((_, index) => outputs[index]).filter((_, index) => included[index] !== false), skipped: false };
  }

  /**
   * One iteration after another, each under `<path>/iteration:<n>`: a
   * `:start` step that claims the node's resources and waits out
   * `intervalMs`, the block, then an `:until` step recording whether that
   * was the last. Every decision is a frame, so a replan walks the same
   * iterations to the same place.
   */
  private repeat(node: RepeatNode, path: string, initial: unknown, outer: Record<string, Settled>, locals: Record<string, unknown>, steps: Step[]): Result {
    const body = this.analysis.childBlocks.get(node.id)?.[0];
    if (!body) {
      return { state: 'failed', error: { kind: ErrorKinds.WorkflowInvalid, message: `repeat "${node.id}" has no block`, terminal: true } };
    }
    let previous = initial;
    let startedAt: string | null = null;
    for (let iteration = 0; iteration < node.maxIterations; iteration += 1) {
      const at = `${path}/iteration:${iteration}`;
      const start = this.recordedStep(node, `${at}:start`, steps, () => this.iterationStart(node, `${at}:start`, startedAt));
      if (start.state !== 'done') {
        return start;
      }
      startedAt = (start.output as { firedAt: string }).firedAt;

      const result = this.block(body, `${at}/`, outer, { ...locals, [node.as ?? REPEAT_DEFAULT_AS]: previous, iteration }, steps);
      if (result.state !== 'done') {
        return result;
      }
      const output = result.skipped ? null : result.output;
      const until = this.recordedStep(node, `${at}:until`, steps, () => this.untilStep(node, `${at}:until`, result.scope));
      if (until.state !== 'done') {
        return until;
      }
      if (until.output === true) {
        return { state: 'done', output, skipped: false };
      }
      previous = output;
    }
    if (node.onMax === 'return') {
      return { state: 'done', output: previous, skipped: false };
    }
    return {
      state: 'failed',
      error: { kind: ErrorKinds.RepeatExhausted, message: `repeat "${node.id}" ran ${node.maxIterations} iterations and its until never held`, terminal: true },
    };
  }

  /** A step of the node's own at `path`: its recorded value, or planned now. */
  private recordedStep(node: WorkflowNode, path: string, steps: Step[], plan: () => Step): Result {
    const frame = this.frames.get(key(path));
    if (!frame) {
      steps.push(plan());
      return { state: 'pending' };
    }
    const recorded = this.recorded(node, frame);
    if (recorded.state === 'failed') {
      return recorded;
    }
    if (recorded.state === 'pending') {
      if (recorded.again) {
        steps.push(plan());
      }
      return { state: 'pending' };
    }
    return { state: 'done', output: this.valueOf(node, frame, recorded.output as NodeStepOutput | null), skipped: false };
  }

  /** Claims per iteration, not per node: that is what makes a rate key pace the loop. */
  private iterationStart(node: RepeatNode, path: string, previousStart: string | null): Step {
    const startedMs = previousStart ? Date.parse(previousStart) : Number.NaN;
    const dueAt = node.intervalMs && Number.isFinite(startedMs) ? new Date(startedMs + node.intervalMs).toISOString() : null;
    const claims = declaredClaims(this.state.run.tenantId, node.policy?.resources ?? this.definition.defaults?.resources);
    return {
      key: key(path),
      kind: StepKinds.repeatStart,
      input: { nodeId: node.id, path, node: stripBlocks(node), args: { dueAt } } satisfies NodeStepInput,
      ...(claims.length > 0 ? { claims } : {}),
    };
  }

  private untilStep(node: RepeatNode, path: string, scope: EvaluationScope): Step {
    let stop: boolean;
    try {
      stop = evaluateValue(node.until, scope) === true;
    } catch (error) {
      const failure = expressionFailure(`the until of repeat "${node.id}"`, error);
      return { key: key(path), kind: StepKinds.expressionError, input: { nodeId: node.id, path, node: stripBlocks(node), args: { message: failure.message } } satisfies NodeStepInput };
    }
    return { key: key(path), kind: StepKinds.repeatUntil, input: { nodeId: node.id, path, node: stripBlocks(node), args: { stop } } satisfies NodeStepInput };
  }

  /** The step that runs a node, with its expressions evaluated now. */
  private plan(node: WorkflowNode, path: string, scope: EvaluationScope): Step {
    const retry = node.policy?.retry ?? this.definition.defaults?.retry;
    let args: Record<string, unknown>;
    try {
      args = this.args(node, scope);
    } catch (error) {
      const failure = expressionFailure(`node "${node.id}"`, error);
      return { key: key(path), kind: StepKinds.expressionError, input: { nodeId: node.id, path, node, args: { message: failure.message } } satisfies NodeStepInput };
    }
    // A repeat claims at each iteration's start instead.
    const claims = node.type === 'repeat' ? [] : declaredClaims(this.state.run.tenantId, node.policy?.resources ?? this.definition.defaults?.resources);
    // A tool node behind an approval claims once approved: its resources go with the call, not the step.
    const gated = node.type === 'tool' && claims.length > 0 && requiresApproval(nodeApproval(node), node.tool.name, this.state.run.approvals);
    return {
      key: key(path),
      kind: StepKinds.node(node.type),
      input: { nodeId: node.id, path, node: stripBlocks(node), args, ...(gated ? { claims } : {}) } satisfies NodeStepInput,
      retry,
      ...(claims.length > 0 && !gated ? { claims } : {}),
    };
  }

  /** A node's arguments: each of its values evaluated, plus the decisions the orchestrator makes for it. */
  private args(node: WorkflowNode, scope: EvaluationScope): Record<string, unknown> {
    switch (node.type) {
      case 'value':
        return { value: evaluateValue(node.value, scope) };
      case 'llm':
        return { prompt: evaluateValue(node.prompt, scope), system: evaluateValue(node.system, scope) };
      case 'tool':
        return { args: evaluateValue(node.args, scope) };
      case 'guard':
        return { passed: evaluateValue(node.when, scope) === true };
      case 'branch': {
        for (const [index, entry] of node.cases.entries()) {
          if (evaluateValue(entry.when, scope) === true) return { taken: index };
        }
        return { taken: node.else ? 'else' : null };
      }
      case 'map': {
        const items = evaluateValue(node.items, scope);
        if (items === null || items === undefined) return { items: [] };
        if (!Array.isArray(items)) throw new ExpressionError(JSON.stringify(node.items), `map "${node.id}": items is not a list`);
        return { items };
      }
      case 'repeat':
        return { initial: evaluateValue(node.initial, scope) ?? null };
      case 'human_input':
        return { prompt: evaluateValue(node.prompt, scope) };
      case 'wait':
        return { dueAt: node.until.kind === 'after' ? new Date(this.state.now.getTime() + node.until.ms).toISOString() : evaluateValue(node.until.time, scope) };
      case 'wait_event':
        return { event: evaluateValue(node.event, scope) };
      case 'emit_event':
        return { event: evaluateValue(node.event, scope), payload: evaluateValue(node.payload, scope) ?? null };
      case 'wait_group':
        return { groupKey: evaluateValue(node.groupKey, scope) };
      case 'dedupe':
        return { key: evaluateValue(node.key, scope) };
      case 'collect':
        return { item: evaluateValue(node.item, scope) };
      default:
        return {};
    }
  }

  /** Where a frame stands: done, failed, in flight, or waiting to be tried again. */
  private recorded(node: WorkflowNode, frame: PlannedFrame): { state: 'done'; output: unknown } | { state: 'pending'; again: boolean } | { state: 'failed'; error: RunError } {
    if (frame.status === 'retry_wait' || frame.status === 'resource_wait') {
      return { state: 'pending', again: needsAttempt(frame, this.state) };
    }
    if (frame.status === 'running' || frame.status === 'cancelled') return { state: 'pending', again: false };
    if (frame.status === 'failed') return { state: 'failed', error: frame.error ?? { kind: ErrorKinds.Unknown, message: `node ${node.id} failed`, terminal: true } };

    const output = frame.output as NodeStepOutput | null;
    if (output?.kind !== 'interrupt') return { state: 'done', output };
    const interrupts = this.interruptsByFrame.get(frame.id) ?? [];
    if (interrupts.some((interrupt) => interrupt.status === 'open')) return { state: 'pending', again: false };
    const failure = this.interruptFailure(node, interrupts, output.interruptId);
    return failure ? { state: 'failed', error: failure } : { state: 'done', output };
  }

  /** The result interrupt for a parked node: the tool call or child run, never the approval in front of it. */
  private resultInterrupt(interrupts: Interrupt[], primaryId: string): Interrupt | undefined {
    return (
      interrupts.find((interrupt) => interrupt.kind === 'tool_call' || interrupt.kind === 'sub_run') ??
      interrupts.find((interrupt) => interrupt.id === primaryId) ??
      interrupts[0]
    );
  }

  private interruptFailure(node: WorkflowNode, interrupts: Interrupt[], primaryId: string): RunError | null {
    const interrupt = this.resultInterrupt(interrupts, primaryId);
    if (!interrupt) return null;
    const resolution = interrupt.resolution ?? {};
    if (interrupt.status === 'expired') return { kind: ErrorKinds.InterruptExpired, message: `node ${node.id} timed out waiting`, terminal: true };
    if (interrupt.status === 'cancelled') return { kind: ErrorKinds.Cancelled, message: `node ${node.id} was cancelled`, terminal: true };
    if (interrupt.kind === 'tool_call' && (resolution.outcome === 'error' || resolution.outcome === 'denied')) {
      return {
        kind: resolution.outcome === 'denied' ? ErrorKinds.ToolDenied : ErrorKinds.ToolError,
        message: String(resolution.errorText ?? resolution.reason ?? `tool ${String(interrupt.payload.toolName)} did not succeed`),
        terminal: true,
      };
    }
    if (interrupt.kind === 'sub_run' && resolution.status !== 'completed') {
      const error = resolution.error as { message?: string } | null | undefined;
      return { kind: ErrorKinds.SubRunFailed, message: error?.message ?? `child run ${String(resolution.status)}`, terminal: true };
    }
    if (interrupt.kind === 'approval' && resolution.approved !== true) {
      return { kind: ErrorKinds.ToolDenied, message: String(resolution.reason ?? 'denied'), terminal: true };
    }
    return null;
  }

  /** What a done node produced: its value, or what resolved its interrupt. */
  private valueOf(node: WorkflowNode, frame: PlannedFrame, output: NodeStepOutput | null): unknown {
    if (!output) return null;
    if (output.kind === 'value') return output.value;
    if (output.kind !== 'interrupt') return null;
    const interrupt = this.resultInterrupt(this.interruptsByFrame.get(frame.id) ?? [], output.interruptId);
    const resolution = interrupt?.resolution ?? {};
    switch (interrupt?.kind) {
      case 'tool_call':
        return resolution.output ?? null;
      case 'sub_run':
        return childOutput(resolution.output);
      case 'human_input':
        return resolution.value ?? null;
      case 'event':
        return resolution.payload ?? null;
      case 'timer':
        return { firedAt: resolution.firedAt ?? null };
      default:
        return node.type === 'wait_group' ? resolution : (resolution ?? null);
    }
  }

  private scope(nodes: Record<string, Settled>, locals: Record<string, unknown>): EvaluationScope {
    const run = this.state.run;
    return {
      input: run.input ?? null,
      nodes,
      run: { id: run.id, startedAt: (run.startedAt ?? run.createdAt).toISOString(), tenantId: run.tenantId },
      locals,
    };
  }

  /** The block's nodes in an order where every node comes after what it waits for. */
  private topological(members: WorkflowNode[]): WorkflowNode[] {
    const byId = new Map(members.map((node) => [node.id, node]));
    const ordered: WorkflowNode[] = [];
    const seen = new Set<string>();
    const visit = (node: WorkflowNode) => {
      if (seen.has(node.id)) return;
      seen.add(node.id);
      for (const dep of this.analysis.deps.get(node.id) ?? []) {
        const before = byId.get(dep);
        if (before) visit(before);
      }
      ordered.push(node);
    };
    for (const node of members) visit(node);
    return ordered;
  }
}

const key = FrameKeys.node;

/** A branch, map or repeat carries its blocks in the definition already; the step only needs the node's own fields. */
function stripBlocks(node: WorkflowNode): WorkflowNode {
  if (node.type === 'branch') return { ...node, cases: node.cases.map((entry) => ({ when: entry.when, block: { nodes: [], output: null } })), else: undefined };
  if (node.type === 'map' || node.type === 'repeat') return { ...node, block: { nodes: [], output: null } };
  return node;
}

function expressionFailure(where: string, error: unknown): RunError {
  const message = error instanceof ExpressionError ? `${where}: "${error.expression}": ${error.message}` : `${where}: ${String(error)}`;
  return { kind: ErrorKinds.ExpressionFailed, message, terminal: true };
}

/**
 * What a child hands the node after it: an agent's structured output when it
 * produced one, otherwise its text. A child workflow's output is passed as is.
 */
function childOutput(output: unknown): unknown {
  if (output && typeof output === 'object' && !Array.isArray(output)) {
    const record = output as Record<string, unknown>;
    if ('structured' in record) return record.structured;
    if (typeof record.text === 'string' && 'messageId' in record) return record.text;
  }
  return output ?? null;
}

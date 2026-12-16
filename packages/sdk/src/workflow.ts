import {
  REPEAT_DEFAULT_AS,
  type ApprovalPolicy,
  type CompactionSetting,
  type DedupeWindow,
  type DefinitionProblem,
  type ModelSettings,
  type NodePolicy as WireNodePolicy,
  type RetryPolicy,
  type ResourceClaimSpec,
  type TurnContext,
  type WorkflowBlock,
  type WorkflowDefinition,
  type WorkflowNode,
  type WorkflowValue,
} from '@junction/shared/v1';
import { validateWorkflow } from '@junction/workflow';
import type { z } from 'zod';
import { compileValue, ref, template, type In, type Out, type Ref, type Template } from './expr.js';
import { jsonSchema } from './schema.js';
import type { ToolSpec } from './tools.js';

/** A node in the workflow: its id, and references to what it produced. */
export interface NodeHandle<O> {
  readonly id: string;
  readonly output: Ref<O>;
  /** Null unless the node failed under `onError: 'continue'`. */
  readonly error: Ref<{ kind: string; message: string } | null>;
}

/** Per-node policy, and nodes in the same block to run after without reading from them. */
export interface NodePolicy {
  onError?: 'fail' | 'continue';
  retry?: RetryPolicy;
  timeoutMs?: number;
  approval?: 'manual';
  resources?: ResourceClaimSpec[];
  after?: (NodeHandle<unknown> | string)[];
}

type Infer<S, Fallback> = S extends z.ZodType ? z.infer<S> : Fallback;

/**
 * Builds one block: the workflow's own, a branch case, or a map or repeat body. Nodes
 * are added in call order; what the block's callback returns is its output.
 */
export class BlockBuilder<I> {
  readonly nodes: WorkflowNode[] = [];
  /** `w.t\`Hi ${w.input.name}\``: a string template. */
  readonly t = template;

  constructor(
    readonly input: Ref<I>,
    protected readonly ids: Set<string>,
    /** Every tool spec a node uses, across all blocks, so their handlers can resolve a run's calls. */
    readonly used: ToolSpec<unknown, unknown>[] = [],
  ) {}

  value<V>(id: string, value: V, options: { output?: z.ZodType } = {}, policy?: NodePolicy): NodeHandle<Out<V>> {
    return this.add({ id, type: 'value', value: compileValue(value), ...(options.output ? { outputSchema: jsonSchema(options.output) } : {}) }, policy);
  }

  /** A model with everything an agent run has: tools, approvals, structured output, compaction. */
  llm<S extends z.ZodType | undefined = undefined>(
    id: string,
    options: {
      model: string;
      prompt: In<string>;
      system?: In<string>;
      output?: S;
      /** The install's plugins this node opts into; left out, the workflow's. */
      plugins?: string[];
      settings?: ModelSettings;
      tools?: ToolSpec<unknown, unknown>[];
      approval?: ApprovalPolicy;
      maxTurns?: number;
      compaction?: CompactionSetting;
      /** Sent beside the transcript on every turn of the child, never stored. */
      context?: TurnContext;
    },
    policy?: NodePolicy,
  ): NodeHandle<Infer<S, string>> {
    this.used.push(...(options.tools ?? []));
    return this.add({
      id,
      type: 'llm',
      model: options.model,
      prompt: compileValue(options.prompt),
      ...(options.system !== undefined ? { system: compileValue(options.system) } : {}),
      ...(options.output ? { outputSchema: jsonSchema(options.output) } : {}),
      ...(options.plugins?.length ? { plugins: options.plugins } : {}),
      ...(options.settings ? { settings: options.settings } : {}),
      ...(options.tools ? { tools: options.tools.map((tool) => tool.definition) } : {}),
      ...(options.approval ? { approval: options.approval } : {}),
      ...(options.maxTurns !== undefined ? { maxTurns: options.maxTurns } : {}),
      ...(options.compaction !== undefined ? { compaction: options.compaction } : {}),
      ...(options.context ? { context: options.context } : {}),
    }, policy);
  }

  tool<I, O>(id: string, tool: ToolSpec<I, O>, args: In<I>, policy?: NodePolicy): NodeHandle<O> {
    this.used.push(tool as ToolSpec<unknown, unknown>);
    return this.add({ id, type: 'tool', tool: tool.definition, args: compileValue(args) }, policy);
  }

  /**
   * The first case whose condition holds; its block's output is the
   * branch's, so the output's type is the union of every case's. Null when
   * none matched and there is no `else`.
   */
  branch<const C extends readonly (readonly [In<boolean>, (b: BlockBuilder<I>) => unknown])[], E = never>(
    id: string,
    cases: C,
    options: { else?: (b: BlockBuilder<I>) => E } = {},
    policy?: NodePolicy,
  ): NodeHandle<Out<ReturnType<C[number][1]>> | Out<E> | null> {
    return this.add({
      id,
      type: 'branch',
      cases: cases.map(([when, body]) => ({ when: compileValue(when), block: this.block(body) })),
      ...(options.else ? { else: this.block(options.else) } : {}),
    }, policy);
  }

  /** The block once per item, as `options.as`, with `index` beside it. The output is the array of block outputs. */
  map<T, V>(
    id: string,
    items: In<T[]>,
    options: { as: string; concurrency?: number; onItemError?: 'fail' | 'skip' },
    body: (m: BlockBuilder<I>, item: Ref<T>, index: Ref<number>) => V,
    policy?: NodePolicy,
  ): NodeHandle<Out<V>[]> {
    const block = this.block((m) => body(m, ref<T>(options.as), ref<number>('index')));
    return this.add({
      id,
      type: 'map',
      items: compileValue(items),
      as: options.as,
      block,
      ...(options.concurrency !== undefined ? { concurrency: options.concurrency } : {}),
      ...(options.onItemError ? { onItemError: options.onItemError } : {}),
    }, policy);
  }

  /**
   * The block again and again, one iteration after another, until the
   * body's `r.until(...)` holds after an iteration, at most `maxIterations`
   * times. `iteration` counts from 0; `previous` is the iteration before's
   * output, `initial` on the first. The output is the last iteration's.
   * `intervalMs` spaces iteration starts; `policy.resources` are claimed once
   * per iteration, so a rate key on them paces the loop.
   */
  repeat<V>(
    id: string,
    options: { maxIterations: number; initial?: In<unknown>; intervalMs?: number; onMax?: 'fail' | 'return'; as?: string },
    body: (r: RepeatBuilder<I>, loop: { iteration: Ref<number>; previous: Ref<unknown> }) => V,
    policy?: NodePolicy,
  ): NodeHandle<Out<V>> {
    const builder = new RepeatBuilder<I>(this.input, this.ids, this.used);
    const output = body(builder, { iteration: ref<number>('iteration'), previous: ref<unknown>(options.as ?? REPEAT_DEFAULT_AS) });
    if (builder.condition === undefined) {
      throw new Error(`repeat "${id}" never calls r.until(…): say what ends it`);
    }
    return this.add({
      id,
      type: 'repeat',
      maxIterations: options.maxIterations,
      block: { nodes: builder.nodes, output: compileValue(output) },
      until: builder.condition,
      ...(options.as !== undefined ? { as: options.as } : {}),
      ...(options.initial !== undefined ? { initial: compileValue(options.initial) } : {}),
      ...(options.intervalMs !== undefined ? { intervalMs: options.intervalMs } : {}),
      ...(options.onMax ? { onMax: options.onMax } : {}),
    }, policy);
  }

  /** Ends this block unless `when` holds; gates every node added after it. */
  guard(id: string, when: In<boolean>, options: { otherwise?: In<unknown> } = {}): NodeHandle<boolean> {
    return this.add({ id, type: 'guard', when: compileValue(when), ...(options.otherwise !== undefined ? { otherwise: compileValue(options.otherwise) } : {}) });
  }

  humanInput<S extends z.ZodType | undefined = undefined>(id: string, options: { prompt: In<string>; output?: S }, policy?: NodePolicy): NodeHandle<Infer<S, unknown>> {
    return this.add({ id, type: 'human_input', prompt: compileValue(options.prompt), ...(options.output ? { outputSchema: jsonSchema(options.output) } : {}) }, policy);
  }

  /** Sleeps durably for `ms` milliseconds from when the node starts. */
  waitFor(id: string, ms: number, policy?: NodePolicy): NodeHandle<{ firedAt: string }> {
    return this.add({ id, type: 'wait', until: { kind: 'after', ms } }, policy);
  }

  /** Sleeps durably until `time`, an ISO time or an expression giving one. */
  waitUntil(id: string, time: In<string>, policy?: NodePolicy): NodeHandle<{ firedAt: string }> {
    return this.add({ id, type: 'wait', until: { kind: 'at', time: compileValue(time) } }, policy);
  }

  waitEvent<T = unknown>(id: string, options: { event: In<string>; match?: string }, policy?: NodePolicy): NodeHandle<T> {
    return this.add({ id, type: 'wait_event', event: compileValue(options.event), ...(options.match ? { match: options.match } : {}) }, policy);
  }

  emitEvent<T>(id: string, options: { event: In<string>; payload?: In<T> }, policy?: NodePolicy): NodeHandle<T> {
    return this.add({ id, type: 'emit_event', event: compileValue(options.event), ...(options.payload !== undefined ? { payload: compileValue(options.payload) } : {}) }, policy);
  }

  waitGroup(id: string, options: { groupKey: In<string> }, policy?: NodePolicy): NodeHandle<{ completed: number; failed: number; cancelled: number; total: number }> {
    return this.add({ id, type: 'wait_group', groupKey: compileValue(options.groupKey) }, policy);
  }

  /** One run per key per window gets through; the others end this block here. */
  dedupe(id: string, options: { key: In<string>; window: DedupeWindow; timezone?: string }): NodeHandle<boolean> {
    return this.add({ id, type: 'dedupe', key: compileValue(options.key), window: options.window, ...(options.timezone ? { timezone: options.timezone } : {}) });
  }

  /** Appends to a collection, which flushes its items into a run of its own workflow. */
  collect(id: string, options: { collection: string; item: In<unknown> }, policy?: NodePolicy): NodeHandle<null> {
    return this.add({ id, type: 'collect', collection: options.collection, item: compileValue(options.item) }, policy);
  }

  private block(body: (b: BlockBuilder<I>) => unknown): WorkflowBlock {
    const builder = new BlockBuilder<I>(this.input, this.ids, this.used);
    const output = body(builder);
    return { nodes: builder.nodes, output: compileValue(output) };
  }

  private add<O>(node: WorkflowNode, policy?: NodePolicy): NodeHandle<O> {
    if (this.ids.has(node.id)) throw new Error(`node id "${node.id}" is used twice; ids are unique across the whole workflow`);
    this.ids.add(node.id);
    if (policy) {
      const { after, ...rest } = policy;
      if (after?.length) node.after = after.map((entry) => (typeof entry === 'string' ? entry : entry.id));
      if (Object.keys(rest).length > 0) node.policy = rest as WireNodePolicy;
    }
    this.nodes.push(node);
    return { id: node.id, output: ref<O>(`nodes.${node.id}.output`), error: ref(`nodes.${node.id}.error`) };
  }
}

/** A repeat's body: a block, and the condition that ends the loop. */
export class RepeatBuilder<I> extends BlockBuilder<I> {
  condition: WorkflowValue | undefined;

  /** Ends the repeat once `when` holds after an iteration. It reads this body's own nodes. Once per body. */
  until(when: In<boolean>): void {
    if (this.condition !== undefined) {
      throw new Error('until is called once in a repeat body');
    }
    this.condition = compileValue(when);
  }
}

/** A built workflow: its JSON definition, ready to submit, and its types. */
export interface WorkflowSpec<I, O> {
  readonly name: string;
  readonly definition: WorkflowDefinition;
  /** The tools its nodes use, kept with their caller-side handlers for `runs.follow`. */
  readonly tools: readonly ToolSpec<unknown, unknown>[];
  /** Every problem the server would report, checked locally with the same validator. */
  validate(): DefinitionProblem[];
  toJSON(): WorkflowDefinition;
  /** Carry the types for inference; never set. */
  readonly __input?: I;
  readonly __output?: O;
}

/**
 * Builds a workflow. `build` receives the root block builder and returns the
 * workflow's output; its references compile to CEL, so the result is plain
 * JSON with no code in it.
 */
export function workflow<S extends z.ZodType, V>(
  name: string,
  config: { input: S; description?: string; output?: z.ZodType; defaults?: WireNodePolicy; resources?: ResourceClaimSpec[]; plugins?: string[] },
  build: (w: BlockBuilder<z.infer<S>>) => V,
): WorkflowSpec<z.infer<S>, Out<V>> {
  const root = new BlockBuilder<z.infer<S>>(ref('input'), new Set());
  const output = build(root);
  const definition: WorkflowDefinition = {
    kind: 'workflow',
    schemaVersion: 1,
    name,
    ...(config.description ? { description: config.description } : {}),
    inputSchema: jsonSchema(config.input),
    nodes: root.nodes,
    output: compileValue(output),
    ...(config.output ? { outputSchema: jsonSchema(config.output) } : {}),
    ...(config.defaults ? { defaults: config.defaults } : {}),
    ...(config.resources ? { resources: config.resources } : {}),
    ...(config.plugins?.length ? { plugins: config.plugins } : {}),
  };
  return {
    name,
    definition,
    tools: root.used,
    validate: () => validateWorkflow(definition),
    toJSON: () => definition,
  };
}

export type { Template };

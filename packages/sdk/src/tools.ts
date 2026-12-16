import type { Interrupt, ResourceClaimSpec, ToolDefinition, ToolRetry } from '@junction/shared/v1';
import type { z } from 'zod';
import type { AgentSpec } from './agent.js';
import { jsonSchema } from './schema.js';
import type { WorkflowSpec } from './workflow.js';

/** What a handler is told about the call it is resolving. */
export interface ToolContext {
  /** The `tool_call` interrupt: its id, the run it belongs to, which attempt this is. */
  interrupt: Interrupt;
  signal: AbortSignal;
}

/** Runs a direct tool on the caller's side. Junction never runs it; the SDK does, in `runs.follow`. */
export type ToolHandler<I, O> = (input: I, context: ToolContext) => O | Promise<O>;

/** A tool a workflow or an agent can invoke, typed by the input it takes and the output it returns. */
export interface ToolSpec<I, O> {
  readonly definition: ToolDefinition;
  /**
   * A direct tool's handler, if it was given one. Never sent to the server.
   * Method syntax on purpose: it lets a list of tools with different inputs
   * be one `ToolSpec<unknown, unknown>[]`.
   */
  execute?(input: I, context: ToolContext): O | Promise<O>;
  /** A sub-agent's own tools, so their handlers are found too. */
  readonly tools?: readonly ToolSpec<unknown, unknown>[];
  /** Carry the types for inference; never set. */
  readonly __input?: I;
  readonly __output?: O;
}

/**
 * Thrown from a handler to fail the call with more than a message: the
 * usage it reported against the tool's declared resources, or a request to
 * try again after a backoff instead of telling the model it failed.
 */
export class ToolError extends Error {
  constructor(
    message: string,
    readonly options: { retry?: ToolRetry; usage?: Record<string, number> } = {},
  ) {
    super(message);
    this.name = 'ToolError';
  }
}

type Infer<S, Fallback> = S extends z.ZodType ? z.infer<S> : Fallback;

export const tools = {
  /** A tool the caller runs: a `tool_call` it resolves with the result, by hand or with `execute`. */
  direct<I extends z.ZodType, O extends z.ZodType | undefined = undefined>(
    name: string,
    options: {
      input: I;
      output?: O;
      description?: string;
      resources?: ResourceClaimSpec[];
      execute?: ToolHandler<z.infer<I>, Infer<O, unknown>>;
      /** The tool queue its calls go to, for workers to run. Wins over the run's `toolQueue`. */
      queue?: string;
    },
  ): ToolSpec<z.infer<I>, Infer<O, unknown>> {
    return {
      definition: {
        type: 'direct',
        name,
        description: options.description,
        inputSchema: jsonSchema(options.input),
        ...(options.output ? { outputSchema: jsonSchema(options.output) } : {}),
        ...(options.resources ? { resources: options.resources } : {}),
        ...(options.queue ? { queue: options.queue } : {}),
      },
      ...(options.execute ? { execute: options.execute } : {}),
    };
  },

  /**
   * A sub-agent: an agent other agents and workflows call as a tool, run as
   * a child, given its `agent(...)` spec. Without `input` it takes
   * `{ prompt }`; `prompt` is a template for its first message over the input.
   */
  agent<O = string, I extends z.ZodType | undefined = undefined>(
    name: string,
    source: AgentSpec<O>,
    options: { input?: I; prompt?: string; description?: string; resources?: ResourceClaimSpec[] } = {},
  ): ToolSpec<Infer<I, { prompt: string }>, O> {
    const { kind: _kind, ...agent } = source.definition;
    return {
      definition: {
        type: 'agent',
        name,
        description: options.description,
        ...(options.input ? { inputSchema: jsonSchema(options.input) } : {}),
        ...(options.prompt ? { prompt: options.prompt } : {}),
        ...(options.resources ? { resources: options.resources } : {}),
        agent,
      },
      tools: source.tools,
    };
  },

  /** A tool that is a workflow, carried inline: calling it starts a child run of it. */
  workflow<I, O>(source: WorkflowSpec<I, O>, options: { name?: string; description?: string } = {}): ToolSpec<I, O> {
    const { kind: _kind, ...workflow } = source.definition;
    return { definition: { type: 'workflow', name: options.name ?? source.name, description: options.description ?? source.definition.description, workflow } };
  },
};

/** Every handler under these tools, sub-agents' included, by tool name. */
export function handlersOf(specs: readonly ToolSpec<unknown, unknown>[]): Map<string, ToolHandler<unknown, unknown>> {
  const handlers = new Map<string, ToolHandler<unknown, unknown>>();
  const visit = (spec: ToolSpec<unknown, unknown>) => {
    if (spec.execute) handlers.set(spec.definition.name, spec.execute);
    for (const child of spec.tools ?? []) visit(child);
  };
  for (const spec of specs) visit(spec);
  return handlers;
}

import type { AgentDefinition, ApprovalPolicy, CompactionSetting, ModelSettings, RetryPolicy, TurnContext } from '@junction/shared/v1';
import { processNameProblem } from '@junction/workflow';
import type { z } from 'zod';
import type { Skill } from './context.js';
import { jsonSchema } from './schema.js';
import type { ToolSpec } from './tools.js';

type Infer<S, Fallback> = S extends z.ZodType ? z.infer<S> : Fallback;

/**
 * An agent: a model that loops over its tools until it answers. Run it with
 * `junction.agents.run`, or hand it to `tools.agent` to make it a sub-agent
 * another agent or a workflow can call. `O` is what it answers with: the
 * parsed `output` when a schema is given, else its final text.
 */
export interface AgentSpec<O> {
  readonly definition: AgentDefinition;
  /** The tools, kept with their caller-side handlers for `runs.follow`. */
  readonly tools: readonly ToolSpec<unknown, unknown>[];
  toJSON(): AgentDefinition;
  /** Carries the type for inference; never set. */
  readonly __output?: O;
}

export function agent<O extends z.ZodType | undefined = undefined>(options: {
  /** Its runs carry it as `processName`. Lower-case letters, digits, `.`, `_` and `-`, as a workflow's. */
  name: string;
  model: string;
  /** The install's plugins to opt into, by name: fallbacks, routing, structured-output delegation. */
  plugins?: string[];
  system?: string;
  tools?: ToolSpec<unknown, unknown>[];
  /** Answer with JSON matching this; the run's output is then the parsed object. */
  output?: O;
  maxTurns?: number;
  settings?: ModelSettings;
  approval?: ApprovalPolicy;
  retry?: RetryPolicy;
  compaction?: CompactionSetting;
  /** Sent beside the transcript on every turn, never stored: facts, the time, a schema. */
  context?: TurnContext;
  /**
   * Skills a `context` plugin's endpoint may offer per turn. Their tools'
   * handlers run here when the model calls them; their definitions are not
   * sent with the agent, since the endpoint offers them turn by turn.
   */
  skills?: Skill[];
}): AgentSpec<Infer<O, string>> {
  const problem = processNameProblem(options.name);
  if (problem) throw new Error(`agent "${options.name}": ${problem}`);
  const definition: AgentDefinition = {
    kind: 'agent',
    name: options.name,
    model: options.model,
    ...(options.plugins?.length ? { plugins: options.plugins } : {}),
    ...(options.system !== undefined ? { system: options.system } : {}),
    ...(options.tools?.length ? { tools: options.tools.map((tool) => tool.definition) } : {}),
    ...(options.output ? { outputSchema: jsonSchema(options.output) } : {}),
    ...(options.maxTurns !== undefined ? { maxTurns: options.maxTurns } : {}),
    ...(options.settings ? { settings: options.settings } : {}),
    ...(options.approval ? { approval: options.approval } : {}),
    ...(options.retry ? { retry: options.retry } : {}),
    ...(options.compaction !== undefined ? { compaction: options.compaction } : {}),
    ...(options.context ? { context: options.context } : {}),
  };
  // The skills' tools ride along for their handlers only: `runs.follow` finds them here, the definition never names them.
  const tools = [...(options.tools ?? []), ...(options.skills ?? []).flatMap((skill) => skill.tools)];
  return { definition, tools, toJSON: () => definition };
}

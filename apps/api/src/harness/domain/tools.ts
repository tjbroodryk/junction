import type { AgentDefinition, AgentToolDefinition, ToolDefinition, WorkflowDefinition, WorkflowToolDefinition } from '@junction/shared/v1';
import { evaluateValue, toolInputSchema as declaredInputSchema } from '@junction/workflow';
import { RunId } from '../../kernel/index.js';
import type { Run } from './run.js';

/** A tool that runs as a child run with its own orchestrator. */
export type ChildTool = AgentToolDefinition | WorkflowToolDefinition;

/** What the tool accepts. An agent tool that declares nothing takes a prompt; a workflow tool, its workflow's input. */
export function toolInputSchema(tool: ToolDefinition): Record<string, unknown> {
  return declaredInputSchema(tool) ?? { type: 'object' };
}

export function toolDescription(tool: ToolDefinition): string | undefined {
  if (tool.description) return tool.description;
  if (tool.type === 'agent') return `Delegate to the ${tool.name} agent.`;
  if (tool.type === 'workflow') return `Run the ${tool.name} workflow.`;
  return undefined;
}

/**
 * The id of the child run a call starts. A function of the call, so a retried
 * dispatch re-finds the child the first attempt started.
 */
export function childRunIdFor(run: Run, toolCallId: string): string {
  return RunId.from(`run_${stableSuffix(`${run.id}:${toolCallId}`)}`).value;
}

/**
 * What the child run is started with. An agent's first user message is the
 * tool's `prompt`, a `${…}` template with the tool input as `input`; else the
 * input's own prompt or messages; else the input as JSON. A workflow takes the
 * input as it is. `outputSchema` is the calling node's, used when the agent
 * declares none.
 */
export function childSpec(
  run: Run,
  tool: ChildTool,
  input: unknown,
  outputSchema?: Record<string, unknown>,
): { agent: Omit<AgentDefinition, 'kind'> | null; workflow: Omit<WorkflowDefinition, 'kind'> | null; input: unknown } {
  if (tool.type === 'workflow') return { agent: null, workflow: tool.workflow, input };
  const scope = { input, nodes: {}, run: { id: run.id, startedAt: (run.startedAt ?? run.createdAt).toISOString(), tenantId: run.tenantId } };
  const prompt = tool.prompt ? String(evaluateValue({ $tpl: tool.prompt }, scope)) : hasPrompt(input) ? input : JSON.stringify(input ?? null);
  return {
    agent: { ...tool.agent, outputSchema: tool.agent.outputSchema ?? outputSchema },
    workflow: null,
    input: prompt,
  };
}

function hasPrompt(input: unknown): boolean {
  if (typeof input === 'string') return true;
  if (!input || typeof input !== 'object') return false;
  const record = input as Record<string, unknown>;
  return typeof record.prompt === 'string' || Array.isArray(record.messages);
}

/** A 24-hex-character digest of a string, for ids that must be the same on every attempt. */
export function stableSuffix(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193);
    h2 = Math.imul(h2 ^ code, 0x811c9dc5);
  }
  const hex = (n: number) => (n >>> 0).toString(16).padStart(8, '0');
  return `${hex(h1)}${hex(h2)}${hex(h1 ^ h2)}`;
}

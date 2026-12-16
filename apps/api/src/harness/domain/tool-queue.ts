import type { ToolDefinition } from '@junction/shared/v1';
import type { Run } from './run.js';

export { queueNameProblem } from '@junction/workflow';

/** The queue a call to `tool` from `run` goes to: the tool's own, else the run's. Null: the caller resolves it. */
export function queueFor(run: Pick<Run, 'toolQueue'>, tool: ToolDefinition): string | null {
  if (tool.type !== 'direct') return null;
  return tool.queue ?? run.toolQueue ?? null;
}

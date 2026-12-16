import { BUILTIN_PROCESS_PREFIX, RUN_PRIORITY, type CompactionChoice, type DefinitionProblem, type ProcessDefinition, type ToolDefinition } from '@junction/shared/v1';
import { processNameProblem, queueNameProblem, toolProblems, turnContextProblems, validateWorkflow } from '@junction/workflow';
import { callerKeyProblem } from '../../limits/domain/resource-key.js';
import { approvalOverrideProblem } from './approval.js';
import { compactionProblems } from './compaction.js';
import { isBuiltinProcess } from './run.js';

/**
 * What stops a definition from running, found before a row is written for it.
 *
 * Hand-written rather than a schema library, for the same reason the config
 * loader is: the mistakes worth catching are a missing model, an empty graph,
 * a tool with no schema, and each is one line to check and one sentence to
 * explain. A schema would add a dependency and a second place to look.
 *
 * `builtin`: the top-level name is junction's, a reserved one or one it
 * derived, and is not held to the caller's rule.
 */
export function definitionProblems(definition: ProcessDefinition, { builtin = false }: { builtin?: boolean } = {}, base = ''): DefinitionProblem[] {
  const problems = declaredKeyProblems(definition, base);
  const at = (path: string, message: string) => problems.push({ path: `${base}${path}`, message });
  switch (definition.kind) {
    case 'agent': {
      if (!builtin) {
        const problem = processNameProblem(definition.name);
        if (problem) at('/name', `An agent's ${problem}`);
      }
      if (!definition.model || typeof definition.model !== 'string') at('/model', 'An agent definition needs a model');
      const names = new Set<string>();
      (definition.tools ?? []).forEach((tool, index) => {
        problems.push(...toolDefinitionProblems(tool, `${base}/tools/${index}`));
        if (names.has(tool.name)) at(`/tools/${index}/name`, `Two tools are named "${tool.name}"`);
        names.add(tool.name);
      });
      if (definition.maxTurns !== undefined && definition.maxTurns < 1) at('/maxTurns', 'maxTurns must be at least 1');
      if (definition.plugins !== undefined && (!Array.isArray(definition.plugins) || definition.plugins.some((name) => typeof name !== 'string'))) {
        at('/plugins', "`plugins` is a list of the deployment's plugin names");
      }
      const compaction = compactionChoiceProblem(definition.compaction);
      if (compaction) at('/compaction', compaction);
      if (definition.compact !== undefined && definition.compact !== 'now') at('/compact', '`compact` is "now", or left out');
      if (definition.compact === 'now' && definition.compaction === 'off') at('/compaction', 'Compacting now needs a compaction policy, not `compaction: "off"`');
      problems.push(...turnContextProblems(definition.context, `${base}/context`));
      return problems;
    }
    case 'tool':
      problems.push(...toolDefinitionProblems(definition.tool, `${base}/tool`));
      if (definition.tool.type !== 'direct') at('/tool/type', 'A tool run runs a direct tool; start an agent or workflow run for the others');
      if (!builtin && isBuiltinProcess(definition.tool.name)) {
        at('/tool/name', `A tool process's name is its tool's, and names starting "${BUILTIN_PROCESS_PREFIX}" are junction's own`);
      }
      return problems;
    case 'workflow':
      problems.push(...validateWorkflow(definition, base));
      return problems;
    default:
      at('/kind', `Unknown process kind "${String((definition as { kind?: unknown }).kind)}"`);
      return problems;
  }
}

/** What is wrong with how a run is asked to start, apart from its definition. */
export function startProblems(options: { priority?: unknown; toolQueue?: unknown; approvals?: unknown }): string[] {
  const problems: string[] = [];
  if (options.approvals !== undefined) {
    const problem = approvalOverrideProblem(options.approvals);
    if (problem) problems.push(problem);
  }
  const { priority } = options;
  if (priority !== undefined && !(Number.isInteger(priority) && (priority as number) >= RUN_PRIORITY.min && (priority as number) <= RUN_PRIORITY.max)) {
    problems.push(`\`priority\` is a whole number from ${RUN_PRIORITY.min} to ${RUN_PRIORITY.max}`);
  }
  if (options.toolQueue !== undefined) {
    const problem = queueNameProblem(options.toolQueue as string);
    if (problem) problems.push(problem);
  }
  return problems;
}

/** A tool's own shape, and for an agent tool the agent it runs. A workflow tool's workflow is validated as one. */
function toolDefinitionProblems(tool: ToolDefinition, path: string): DefinitionProblem[] {
  const problems = toolProblems(tool, path);
  if (problems.length > 0 || tool.type !== 'agent') return problems;
  return definitionProblems({ kind: 'agent', ...tool.agent }, {}, `${path}/agent`);
}

/**
 * Every `resources` key anywhere in a definition — a tool's, a node's, a
 * workflow's, however deeply nested — is a caller key. Found here, at the
 * start, rather than by the gate halfway through a run.
 */
function declaredKeyProblems(value: unknown, path: string): DefinitionProblem[] {
  if (Array.isArray(value)) return value.flatMap((item, index) => declaredKeyProblems(item, `${path}/${index}`));
  if (typeof value !== 'object' || value === null) return [];
  return Object.entries(value).flatMap(([field, child]): DefinitionProblem[] => {
    if (field !== 'resources' || !Array.isArray(child)) return declaredKeyProblems(child, `${path}/${field}`);
    return (child as { key?: unknown; estimate?: unknown }[]).flatMap((spec, index) => {
      const at = `${path}/resources/${index}`;
      const found: DefinitionProblem[] = [];
      const keyProblem = callerKeyProblem(String(spec?.key));
      if (keyProblem) found.push({ path: `${at}/key`, message: keyProblem });
      if (spec?.estimate !== undefined && (typeof spec.estimate !== 'number' || spec.estimate < 0)) {
        found.push({ path: `${at}/estimate`, message: `The estimate for "${String(spec.key)}" must be a non-negative number` });
      }
      return found;
    });
  });
}

function compactionChoiceProblem(setting: unknown): string | null {
  if (setting === undefined || setting === 'off') return null;
  const choice = setting as CompactionChoice;
  switch (typeof choice === 'object' && choice !== null ? choice.kind : undefined) {
    case 'named':
      return typeof (choice as { name: unknown }).name === 'string' ? null : 'compaction.name must be a policy name';
    case 'policy': {
      const problems = compactionProblems((choice as { policy: unknown }).policy);
      return problems.length > 0 ? `The compaction policy is invalid: ${problems.join('; ')}` : null;
    }
    default:
      return 'compaction is "off", `{ kind: "policy", policy }` or `{ kind: "named", name }`';
  }
}

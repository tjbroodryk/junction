import {
  BUILTIN_PROCESS_PREFIX,
  DEDUPE_WINDOWS,
  REPEAT_MAX_ITERATIONS,
  WORKFLOW_NODE_TYPES,
  type DefinitionProblem,
  type ToolDefinition,
  type WaitUntil,
  type WorkflowBlock,
  type WorkflowDefinition,
  type WorkflowNode,
} from '@junction/shared/v1';
import { analyze, isIdentifier, isReservedName, type Analysis, type BlockInfo, type ExpressionSite } from './analysis.js';
import { checkExpression, type CelDeclaration } from './cel.js';
import { celType, outputSchemaOf } from './schema.js';

const NAME = /^[a-z0-9][a-z0-9._-]{0,99}$/;
const COLLECTION = /^[a-z0-9][a-z0-9._-]{0,99}$/;

/** A workflow's or an agent's name: the `processName` its runs carry. */
export function processNameProblem(name: unknown): string | null {
  if (typeof name !== 'string' || !NAME.test(name)) {
    return 'name must be lower-case letters, digits, ".", "_" or "-", starting with a letter or digit';
  }
  if (name.startsWith(BUILTIN_PROCESS_PREFIX)) return `name may not start "${BUILTIN_PROCESS_PREFIX}": those are junction's own`;
  return null;
}

/**
 * Every problem with a workflow definition, each with a JSON Pointer into it.
 * Empty means it can be run. The SDK and the server run this same
 * function, so a definition that passes locally passes on submit.
 */
export function validateWorkflow(definition: unknown, base = ''): DefinitionProblem[] {
  const problems: DefinitionProblem[] = [];
  if (!definition || typeof definition !== 'object') return [{ path: base || '/', message: 'a workflow definition must be an object' }];
  const def = definition as WorkflowDefinition;

  if (def.schemaVersion !== 1) problems.push({ path: `${base}/schemaVersion`, message: 'schemaVersion must be 1' });
  const name = processNameProblem(def.name);
  if (name) problems.push({ path: `${base}/name`, message: name });
  if (!def.inputSchema || typeof def.inputSchema !== 'object' || Array.isArray(def.inputSchema)) {
    problems.push({ path: `${base}/inputSchema`, message: 'inputSchema must be a JSON Schema object' });
  }
  if (!Array.isArray(def.nodes)) {
    problems.push({ path: `${base}/nodes`, message: 'nodes must be a list' });
    return problems;
  }
  if (def.output === undefined) problems.push({ path: `${base}/output`, message: 'a workflow declares its output' });

  const { analysis, problems: found } = analyze(def);
  for (const problem of found) problems.push({ ...problem, path: `${base}${problem.path}` });
  for (const info of analysis.nodes.values()) {
    for (const problem of nodeProblems(info.node, info.pointer)) problems.push({ ...problem, path: `${base}${problem.path}` });
    for (const block of analysis.childBlocks.get(info.node.id) ?? []) {
      if (block.block.output === undefined) problems.push({ path: `${base}${block.pointer}/output`, message: 'a block declares its output' });
    }
  }

  // Types only where the rest is sound: a type error about a node that does
  // not exist would only repeat the first problem.
  if (problems.length === 0) {
    for (const site of analysis.sites) {
      const problem = typeProblem(site, def, analysis);
      if (problem) problems.push({ ...problem, path: `${base}${problem.path}` });
    }
  }
  return problems;
}

function nodeProblems(node: WorkflowNode, pointer: string): DefinitionProblem[] {
  const problems: DefinitionProblem[] = [];
  const need = (condition: boolean, field: string, message: string) => {
    if (!condition) problems.push({ path: `${pointer}/${field}`, message });
  };

  if (!(WORKFLOW_NODE_TYPES as readonly string[]).includes(node.type)) {
    return [{ path: `${pointer}/type`, message: `"${String(node.type)}" is not a node type; use one of ${WORKFLOW_NODE_TYPES.join(', ')}` }];
  }
  if (node.after !== undefined && !Array.isArray(node.after)) problems.push({ path: `${pointer}/after`, message: 'after must be a list of node ids' });
  if (node.policy?.onError !== undefined && node.policy.onError !== 'fail' && node.policy.onError !== 'continue') {
    problems.push({ path: `${pointer}/policy/onError`, message: 'onError is "fail" or "continue"' });
  }
  if (node.policy?.approval !== undefined && (node.policy.approval !== 'manual' || node.type !== 'tool')) {
    problems.push({ path: `${pointer}/policy/approval`, message: 'approval is "manual", on a tool node' });
  }

  switch (node.type) {
    case 'value':
      need(node.value !== undefined, 'value', 'a value node needs a value');
      break;
    case 'llm':
      need(typeof node.model === 'string' && node.model.length > 0, 'model', 'an llm node needs a model');
      need(node.prompt !== undefined, 'prompt', 'an llm node needs a prompt');
      need(node.maxTurns === undefined || (Number.isInteger(node.maxTurns) && node.maxTurns >= 1), 'maxTurns', 'maxTurns must be at least 1');
      problems.push(...turnContextProblems(node.context, `${pointer}/context`));
      if (node.tools !== undefined && !Array.isArray(node.tools)) {
        need(false, 'tools', 'tools must be a list');
      } else {
        const names = new Set<string>();
        (node.tools ?? []).forEach((tool, index) => {
          problems.push(...toolProblems(tool, `${pointer}/tools/${index}`));
          if (tool?.name && names.has(tool.name)) problems.push({ path: `${pointer}/tools/${index}/name`, message: `two tools are named "${tool.name}"` });
          if (tool?.name) names.add(tool.name);
        });
      }
      break;
    case 'tool':
      problems.push(...toolProblems(node.tool, `${pointer}/tool`));
      need(node.args !== undefined, 'args', 'a tool node needs args, {} for none');
      break;
    case 'branch':
      need(Array.isArray(node.cases) && node.cases.length > 0, 'cases', 'a branch needs at least one case');
      (node.cases ?? []).forEach((entry, index) => {
        if (entry?.when === undefined) problems.push({ path: `${pointer}/cases/${index}/when`, message: 'a case needs a when' });
        if (!entry?.block) problems.push({ path: `${pointer}/cases/${index}/block`, message: 'a case needs a block' });
      });
      break;
    case 'map':
      need(node.items !== undefined, 'items', 'a map needs items');
      need(isIdentifier(node.as) && !isReservedName(node.as), 'as', 'as names the loop variable: an identifier that is not input, nodes, run, index, iteration or event');
      need(!!node.block, 'block', 'a map needs a block');
      need(node.concurrency === undefined || (Number.isInteger(node.concurrency) && node.concurrency > 0), 'concurrency', 'concurrency is a positive whole number');
      need(node.onItemError === undefined || node.onItemError === 'fail' || node.onItemError === 'skip', 'onItemError', 'onItemError is "fail" or "skip"');
      break;
    case 'repeat':
      need(!!node.block, 'block', 'a repeat needs a block');
      need(node.until !== undefined, 'until', 'a repeat needs until: the condition that ends it');
      need(
        Number.isInteger(node.maxIterations) && node.maxIterations >= 1 && node.maxIterations <= REPEAT_MAX_ITERATIONS,
        'maxIterations',
        `maxIterations is a whole number from 1 to ${REPEAT_MAX_ITERATIONS}`,
      );
      need(node.as === undefined || (isIdentifier(node.as) && !isReservedName(node.as)), 'as', 'as names the previous output: an identifier that is not input, nodes, run, index, iteration or event');
      need(node.intervalMs === undefined || (Number.isInteger(node.intervalMs) && node.intervalMs >= 0), 'intervalMs', 'intervalMs is whole milliseconds, zero or more');
      need(node.onMax === undefined || node.onMax === 'fail' || node.onMax === 'return', 'onMax', 'onMax is "fail" or "return"');
      break;
    case 'guard':
      need(node.when !== undefined, 'when', 'a guard needs a when');
      break;
    case 'human_input':
      need(node.prompt !== undefined, 'prompt', 'human input needs a prompt');
      break;
    case 'wait': {
      const until = node.until as WaitUntil | undefined;
      switch (until?.kind) {
        case 'after':
          need(typeof until.ms === 'number' && until.ms >= 0, 'until/ms', 'ms is milliseconds, zero or more');
          break;
        case 'at':
          need(until.time !== undefined, 'until/time', 'a wait `at` needs a time');
          break;
        default:
          need(false, 'until', 'a wait needs until: { kind: "after", ms } or { kind: "at", time }');
      }
      break;
    }
    case 'wait_event':
      need(node.event !== undefined, 'event', 'wait_event needs an event');
      need(node.match === undefined || typeof node.match === 'string', 'match', 'match is a CEL expression over event');
      break;
    case 'emit_event':
      need(node.event !== undefined, 'event', 'emit_event needs an event');
      break;
    case 'wait_group':
      need(node.groupKey !== undefined, 'groupKey', 'wait_group needs a groupKey');
      break;
    case 'dedupe':
      need(node.key !== undefined, 'key', 'dedupe needs a key');
      need((DEDUPE_WINDOWS as readonly string[]).includes(node.window), 'window', `window is one of ${DEDUPE_WINDOWS.join(', ')}`);
      need(node.timezone === undefined || validTimezone(node.timezone), 'timezone', 'timezone is an IANA zone such as Europe/London');
      break;
    case 'collect':
      need(typeof node.collection === 'string' && COLLECTION.test(node.collection), 'collection', 'collection is a lower-case name');
      need(node.item !== undefined, 'item', 'collect needs an item');
      break;
  }
  return problems;
}

/** A tool's own shape. An inline workflow tool is validated as a workflow in its own right. */
/**
 * A tool queue's name. Safe as part of an AMQP queue name, a Lambda function
 * name and a URL path: what a delivery adapter may make of it.
 */
const QUEUE_NAME = /^[A-Za-z0-9_-]{1,64}$/;

export function queueNameProblem(name: unknown): string | null {
  if (typeof name !== 'string' || !QUEUE_NAME.test(name)) {
    return `a tool queue is 1–64 of letters, digits, '-' and '_', not ${JSON.stringify(name)}`;
  }
  return null;
}

/**
 * Every problem with a `TurnContext`: messages are `user` or `system` with a
 * `parts` list (an assistant message would break tool-call pairing), the
 * system addition a string. Left out is fine. Shared by an agent definition,
 * an `llm` node and a context plugin's answer.
 */
export function turnContextProblems(context: unknown, pointer: string, options: { tools?: boolean } = {}): DefinitionProblem[] {
  if (context === undefined) return [];
  if (!context || typeof context !== 'object' || Array.isArray(context)) return [{ path: pointer, message: 'context is a mapping of `system`, `before` and `after`' }];
  const problems: DefinitionProblem[] = [];
  const { system, before, after, tools } = context as { system?: unknown; before?: unknown; after?: unknown; tools?: unknown };
  if (system !== undefined && typeof system !== 'string') problems.push({ path: `${pointer}/system`, message: 'system is text added after the definition\'s' });
  if (tools !== undefined) {
    if (!options.tools) problems.push({ path: `${pointer}/tools`, message: 'tools in a context come from a context plugin\'s answer; put a definition\'s tools in `tools`' });
    else if (!Array.isArray(tools)) problems.push({ path: `${pointer}/tools`, message: 'tools is a list of direct tools' });
    else {
      const names = new Set<string>();
      tools.forEach((tool, index) => {
        const at = `${pointer}/tools/${index}`;
        problems.push(...toolProblems(tool, at));
        if (tool?.type !== 'direct') problems.push({ path: `${at}/type`, message: 'a context tool is direct' });
        if (tool?.name && names.has(tool.name)) problems.push({ path: `${at}/name`, message: `two tools are named "${tool.name}"` });
        if (tool?.name) names.add(tool.name);
      });
    }
  }
  for (const [field, list] of [
    ['before', before],
    ['after', after],
  ] as const) {
    if (list === undefined) continue;
    if (!Array.isArray(list)) {
      problems.push({ path: `${pointer}/${field}`, message: `${field} is a list of messages` });
      continue;
    }
    list.forEach((message, index) => {
      const at = `${pointer}/${field}/${index}`;
      const candidate = message as { role?: unknown; parts?: unknown } | null;
      if (!candidate || typeof candidate !== 'object') return problems.push({ path: at, message: 'a message has a role and parts' });
      if (candidate.role !== 'user' && candidate.role !== 'system') problems.push({ path: `${at}/role`, message: 'a context message is `user` or `system`' });
      if (!Array.isArray(candidate.parts) || candidate.parts.length === 0) problems.push({ path: `${at}/parts`, message: 'a message needs at least one part' });
    });
  }
  return problems;
}

export function toolProblems(tool: ToolDefinition | undefined, pointer: string): DefinitionProblem[] {
  if (!tool || typeof tool !== 'object') return [{ path: pointer, message: 'a tool node needs a tool' }];
  const problems: DefinitionProblem[] = [];
  if (typeof tool.name !== 'string' || tool.name.length === 0) problems.push({ path: `${pointer}/name`, message: 'a tool needs a name' });
  switch (tool.type) {
    case 'direct': {
      if (!tool.inputSchema || typeof tool.inputSchema !== 'object') problems.push({ path: `${pointer}/inputSchema`, message: 'a direct tool needs an inputSchema' });
      const queue = tool.queue === undefined ? null : queueNameProblem(tool.queue);
      if (queue) problems.push({ path: `${pointer}/queue`, message: queue });
      break;
    }
    case 'agent': {
      if (!tool.agent || typeof tool.agent.model !== 'string') {
        problems.push({ path: `${pointer}/agent/model`, message: 'an agent tool needs an agent with a model' });
        break;
      }
      const name = processNameProblem(tool.agent.name);
      if (name) problems.push({ path: `${pointer}/agent/name`, message: name });
      break;
    }
    case 'workflow':
      if (tool.workflow && typeof tool.workflow === 'object') problems.push(...validateWorkflow(tool.workflow, `${pointer}/workflow`));
      else problems.push({ path: `${pointer}/workflow`, message: 'a workflow tool needs its workflow' });
      break;
    default:
      problems.push({ path: `${pointer}/type`, message: 'a tool needs a type: direct, agent or workflow' });
  }
  return problems;
}

/** What an expression can see, as declarations for the type checker. */
function declarations(site: ExpressionSite, def: WorkflowDefinition, analysis: Analysis): Record<string, CelDeclaration> {
  const nodes: Record<string, CelDeclaration> = {};
  for (let block: BlockInfo | null = site.block; block; block = block.parent) {
    for (const node of block.block.nodes ?? []) {
      if (analysis.nodes.get(node.id)?.block !== block) continue;
      nodes[node.id] = { output: celType(outputSchemaOf(node)), error: 'dyn' };
    }
  }
  const declared: Record<string, CelDeclaration> = {
    input: celType(def.inputSchema),
    run: { id: 'string', startedAt: 'string', tenantId: 'string' },
  };
  if (Object.keys(nodes).length > 0) declared.nodes = nodes;
  for (const local of site.block.locals) declared[local] = 'dyn';
  if (site.block.inMap) declared.index = 'int';
  if (site.block.inRepeat) declared.iteration = 'int';
  if (site.match) declared.event = 'dyn';
  return declared;
}

function typeProblem(site: ExpressionSite, def: WorkflowDefinition, analysis: Analysis): DefinitionProblem | null {
  const result = checkExpression(site.expression, declarations(site, def, analysis));
  if (!result.valid) return { path: site.pointer, message: `"${site.expression}": ${result.message}` };
  if (site.condition && result.type !== 'bool' && result.type !== 'dyn') {
    return { path: site.pointer, message: `"${site.expression}" is a ${result.type}; a condition must be a bool` };
  }
  return null;
}

function validTimezone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

export type { WorkflowBlock };

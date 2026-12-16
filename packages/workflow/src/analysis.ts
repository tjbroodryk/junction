import { REPEAT_DEFAULT_AS, type DefinitionProblem, type WorkflowBlock, type WorkflowDefinition, type WorkflowNode, type WorkflowValue } from '@junction/shared/v1';
import { ExpressionError, referencesOf } from './cel.js';
import { escapePointer, expressionsIn } from './values.js';

/** A block and where it sits: its owner node, the case it is, and the loop variables in scope inside it. */
export interface BlockInfo {
  block: WorkflowBlock;
  /** JSON Pointer to the block in the definition; '' for the workflow itself. */
  pointer: string;
  parent: BlockInfo | null;
  owner: WorkflowNode | null;
  /** The path segment the block adds to frame keys: `case:0`, `else`, or '' for a map body and the root. */
  segment: string;
  /** Loop variables visible inside, outermost first. */
  locals: string[];
  /** True inside a map body, where `index` is in scope. */
  inMap: boolean;
  /** True inside a repeat body, where `iteration` is in scope. */
  inRepeat: boolean;
}

export interface NodeInfo {
  node: WorkflowNode;
  block: BlockInfo;
  pointer: string;
}

/** One expression in the definition, where it is, and the block it is evaluated in. */
export interface ExpressionSite {
  expression: string;
  pointer: string;
  block: BlockInfo;
  /** The node whose field it is, or null for a block's `output`. */
  node: WorkflowNode | null;
  /** A `when`: must be a boolean. */
  condition: boolean;
  /** A `wait_event` `match`: `event` is in scope. */
  match: boolean;
}

export interface Analysis {
  nodes: Map<string, NodeInfo>;
  blocks: BlockInfo[];
  /** The blocks a node owns: branch cases and `else`, or a map or repeat body. */
  childBlocks: Map<string, BlockInfo[]>;
  /** Same-block nodes a node waits for: what it reads, its `after`, and guards listed before it. */
  deps: Map<string, string[]>;
  sites: ExpressionSite[];
}

const ID = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RESERVED = new Set(['input', 'nodes', 'run', 'index', 'iteration', 'event', 'true', 'false', 'null', 'in', 'as', 'break', 'const', 'continue', 'else', 'for', 'function', 'if', 'import', 'let', 'loop', 'package', 'namespace', 'return', 'var', 'void', 'while']);

export function isIdentifier(name: unknown): name is string {
  return typeof name === 'string' && ID.test(name);
}

export function isReservedName(name: string): boolean {
  return RESERVED.has(name);
}

/**
 * Indexes the definition and checks what can be checked without types: ids,
 * scope, references, dependency cycles. Validation adds types on top; the
 * orchestrator plans from `deps` and `childBlocks`.
 */
export function analyze(definition: Pick<WorkflowDefinition, 'nodes' | 'output'>): { analysis: Analysis; problems: DefinitionProblem[] } {
  const problems: DefinitionProblem[] = [];
  const analysis: Analysis = { nodes: new Map(), blocks: [], childBlocks: new Map(), deps: new Map(), sites: [] };
  const root: BlockInfo = { block: { nodes: definition.nodes ?? [], output: definition.output }, pointer: '', parent: null, owner: null, segment: '', locals: [], inMap: false, inRepeat: false };

  indexBlock(root, analysis, problems);
  for (const site of analysis.sites) checkReferences(site, analysis, problems);
  for (const block of analysis.blocks) dependencies(block, analysis, problems);
  return { analysis, problems };
}

function indexBlock(block: BlockInfo, analysis: Analysis, problems: DefinitionProblem[]): void {
  analysis.blocks.push(block);
  const nodes = Array.isArray(block.block.nodes) ? block.block.nodes : [];
  if (!Array.isArray(block.block.nodes)) problems.push({ path: `${block.pointer}/nodes`, message: 'nodes must be a list' });

  nodes.forEach((node, index) => {
    const pointer = `${block.pointer}/nodes/${index}`;
    if (!node || typeof node !== 'object') {
      problems.push({ path: pointer, message: 'a node must be an object' });
      return;
    }
    if (!isIdentifier(node.id)) {
      problems.push({ path: `${pointer}/id`, message: `node id ${JSON.stringify(node.id)} must be an identifier: letters, digits and _, not starting with a digit` });
      return;
    }
    if (analysis.nodes.has(node.id)) {
      problems.push({ path: `${pointer}/id`, message: `node id "${node.id}" is used twice; ids are unique across the whole workflow` });
      return;
    }
    analysis.nodes.set(node.id, { node, block, pointer });
    for (const field of valueFields(node)) addSites(field.value, `${pointer}/${field.key}`, block, node, field.condition, analysis);
    if (node.type === 'wait_event' && typeof node.match === 'string') {
      analysis.sites.push({ expression: node.match, pointer: `${pointer}/match`, block, node, condition: true, match: true });
    }

    const children: BlockInfo[] = [];
    if (node.type === 'branch') {
      (node.cases ?? []).forEach((entry, caseIndex) => {
        addSites(entry?.when, `${pointer}/cases/${caseIndex}/when`, block, node, true, analysis);
        if (entry?.block) children.push(child(block, entry.block, `${pointer}/cases/${caseIndex}/block`, node, `case:${caseIndex}`));
      });
      if (node.else) children.push(child(block, node.else, `${pointer}/else`, node, 'else'));
    }
    if (node.type === 'map' && node.block) {
      const inner = child(block, node.block, `${pointer}/block`, node, '');
      inner.locals = isIdentifier(node.as) ? [...block.locals, node.as] : block.locals;
      inner.inMap = true;
      children.push(inner);
    }
    if (node.type === 'repeat' && node.block) {
      const as = node.as ?? REPEAT_DEFAULT_AS;
      const inner = child(block, node.block, `${pointer}/block`, node, '');
      inner.locals = isIdentifier(as) ? [...block.locals, as] : block.locals;
      inner.inRepeat = true;
      children.push(inner);
      // `until` reads the iteration's own nodes, so it is checked inside the block.
      addSites(node.until, `${pointer}/until`, inner, node, true, analysis);
    }
    analysis.childBlocks.set(node.id, children);
    for (const inner of children) indexBlock(inner, analysis, problems);
  });

  addSites(block.block.output, `${block.pointer}/output`, block, null, false, analysis);
}

function child(parent: BlockInfo, block: WorkflowBlock, pointer: string, owner: WorkflowNode, segment: string): BlockInfo {
  return { block, pointer, parent, owner, segment, locals: parent.locals, inMap: parent.inMap, inRepeat: parent.inRepeat };
}

function addSites(value: unknown, pointer: string, block: BlockInfo, node: WorkflowNode | null, condition: boolean, analysis: Analysis): void {
  let found: { pointer: string; expression: string }[];
  try {
    found = expressionsIn(value);
  } catch (error) {
    // A template that never closes: reported against the whole value.
    analysis.sites.push({ expression: error instanceof ExpressionError ? error.expression : String(value), pointer, block, node, condition, match: false });
    return;
  }
  for (const site of found) {
    analysis.sites.push({ expression: site.expression, pointer: `${pointer}${site.pointer}`, block, node, condition, match: false });
  }
}

/** The fields of a node that hold values, with their keys. Blocks are walked separately. */
export function valueFields(node: WorkflowNode): { key: string; value: WorkflowValue | undefined; condition: boolean }[] {
  switch (node.type) {
    case 'value':
      return [{ key: 'value', value: node.value, condition: false }];
    case 'llm':
      return [
        { key: 'system', value: node.system, condition: false },
        { key: 'prompt', value: node.prompt, condition: false },
      ];
    case 'tool':
      return [{ key: 'args', value: node.args, condition: false }];
    case 'map':
      return [{ key: 'items', value: node.items, condition: false }];
    // `until` is read in the repeat's block, not beside the node; indexBlock adds it.
    case 'repeat':
      return [{ key: 'initial', value: node.initial, condition: false }];
    case 'guard':
      return [
        { key: 'when', value: node.when, condition: true },
        { key: 'otherwise', value: node.otherwise, condition: false },
      ];
    case 'human_input':
      return [{ key: 'prompt', value: node.prompt, condition: false }];
    case 'wait':
      return [{ key: 'until', value: node.until, condition: false }];
    case 'wait_event':
      return [{ key: 'event', value: node.event, condition: false }];
    case 'emit_event':
      return [
        { key: 'event', value: node.event, condition: false },
        { key: 'payload', value: node.payload, condition: false },
      ];
    case 'wait_group':
      return [{ key: 'groupKey', value: node.groupKey, condition: false }];
    case 'dedupe':
      return [{ key: 'key', value: node.key, condition: false }];
    case 'collect':
      return [{ key: 'item', value: node.item, condition: false }];
    default:
      return [];
  }
}

/** The owners up the chain from a block: a node cannot read the branch, map or repeat it sits inside. */
function enclosingOwners(block: BlockInfo): Set<string> {
  const owners = new Set<string>();
  for (let current: BlockInfo | null = block; current; current = current.parent) {
    if (current.owner) owners.add(current.owner.id);
  }
  return owners;
}

function inChain(block: BlockInfo, target: BlockInfo): boolean {
  for (let current: BlockInfo | null = block; current; current = current.parent) {
    if (current === target) return true;
  }
  return false;
}

/** What `type(x)` is compared against: CEL's own identifiers, never a workflow's variables. */
const CEL_TYPE_NAMES = ['bool', 'int', 'uint', 'double', 'string', 'bytes', 'list', 'map', 'null_type', 'type'];

function checkReferences(site: ExpressionSite, analysis: Analysis, problems: DefinitionProblem[]): void {
  let refs: ReturnType<typeof referencesOf>;
  try {
    refs = referencesOf(site.expression);
  } catch (error) {
    problems.push({ path: site.pointer, message: `${quote(site.expression)} does not parse: ${error instanceof Error ? error.message : String(error)}` });
    return;
  }
  const allowed = new Set(['input', 'nodes', 'run', ...CEL_TYPE_NAMES, ...site.block.locals]);
  if (site.block.inMap) allowed.add('index');
  if (site.block.inRepeat) allowed.add('iteration');
  if (site.match) allowed.add('event');
  for (const identifier of refs.identifiers) {
    if (identifier === 'nodes') continue;
    if (!allowed.has(identifier)) problems.push({ path: site.pointer, message: `${quote(site.expression)} reads "${identifier}", which is not in scope here` });
  }
  const owners = enclosingOwners(site.block);
  for (const id of refs.nodes) {
    const target = analysis.nodes.get(id);
    if (!target) {
      problems.push({ path: site.pointer, message: `${quote(site.expression)} reads nodes.${id}, and there is no node "${id}"` });
    } else if (site.node && id === site.node.id) {
      problems.push({ path: site.pointer, message: `node "${id}" reads its own output` });
    } else if (owners.has(id)) {
      problems.push({ path: site.pointer, message: `${quote(site.expression)} reads nodes.${id} from inside it; use the block's own nodes or what ${id} was given` });
    } else if (!inChain(site.block, target.block)) {
      problems.push({ path: site.pointer, message: `${quote(site.expression)} reads nodes.${id}, which is inside another block; read that block's output instead` });
    }
  }
}

/** Every node a node reads, from its own fields and anywhere inside its blocks. */
function deepReads(node: WorkflowNode, analysis: Analysis): Set<string> {
  const reads = new Set<string>();
  const collect = (sites: ExpressionSite[]) => {
    for (const site of sites) {
      try {
        for (const id of referencesOf(site.expression).nodes) reads.add(id);
      } catch {
        // Reported by checkReferences.
      }
    }
  };
  const info = analysis.nodes.get(node.id);
  collect(analysis.sites.filter((site) => site.node === node));
  for (const block of analysis.childBlocks.get(node.id) ?? []) {
    collect(analysis.sites.filter((site) => site.block === block && site.node === null));
    for (const inner of block.block.nodes ?? []) {
      if (inner && analysis.nodes.get(inner.id)?.block === block) for (const id of deepReads(inner, analysis)) reads.add(id);
    }
  }
  if (info) reads.delete(node.id);
  return reads;
}

function dependencies(block: BlockInfo, analysis: Analysis, problems: DefinitionProblem[]): void {
  const members = (block.block.nodes ?? []).filter((node) => node && analysis.nodes.get(node.id)?.block === block);
  const ids = new Set(members.map((node) => node.id));
  const gates: string[] = [];

  members.forEach((node, index) => {
    const deps = new Set<string>();
    for (const id of deepReads(node, analysis)) if (ids.has(id)) deps.add(id);
    for (const gate of gates) deps.add(gate);
    for (const [afterIndex, id] of (node.after ?? []).entries()) {
      if (!ids.has(id)) {
        problems.push({ path: `${block.pointer}/nodes/${index}/after/${afterIndex}`, message: `"${id}" is not a node in this block` });
        continue;
      }
      deps.add(id);
    }
    deps.delete(node.id);
    analysis.deps.set(node.id, [...deps]);
    if (node.type === 'guard' || node.type === 'dedupe') gates.push(node.id);
  });

  // Cycles: a depth-first walk over this block's dependency edges.
  const state = new Map<string, 'visiting' | 'done'>();
  const visit = (id: string, trail: string[]): void => {
    if (state.get(id) === 'done') return;
    if (state.get(id) === 'visiting') {
      const cycle = [...trail.slice(trail.indexOf(id)), id];
      problems.push({ path: analysis.nodes.get(id)?.pointer ?? block.pointer, message: `these nodes wait for each other: ${cycle.join(' → ')}` });
      return;
    }
    state.set(id, 'visiting');
    for (const dep of analysis.deps.get(id) ?? []) visit(dep, [...trail, id]);
    state.set(id, 'done');
  };
  for (const id of ids) visit(id, []);
}

function quote(expression: string): string {
  return expression.length > 60 ? `"${expression.slice(0, 57)}…"` : `"${expression}"`;
}

export { escapePointer };

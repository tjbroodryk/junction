import { describe, expect, test } from 'bun:test';
import type { WorkflowDefinition } from '@junction/shared/v1';
import { analyze, validateWorkflow } from '../src/index.js';
import { ticketTriage } from './fixtures.js';

function messages(definition: unknown): string[] {
  return validateWorkflow(definition).map((problem) => `${problem.path}: ${problem.message}`);
}

describe('validateWorkflow', () => {
  test('the docs example is valid', () => {
    expect(messages(ticketTriage())).toEqual([]);
  });

  test('dependencies come from references, the guard gates what follows it, and blocks pass reads up to their owner', () => {
    const { analysis } = analyze(ticketTriage());
    expect(analysis.deps.get('support')).toEqual([]);
    expect(analysis.deps.get('classify')).toEqual(['support']);
    expect(analysis.deps.get('docs')).toEqual(['support']);
    expect(analysis.deps.get('score')?.sort()).toEqual(['docs', 'support']);
    expect(analysis.deps.get('route')?.sort()).toEqual(['classify', 'support']);
    expect(analysis.deps.get('relevance')).toEqual([]);
  });

  test('a misspelt node is reported where it is read', () => {
    const def = ticketTriage();
    def.output = { label: { $expr: 'nodes.clasify.output.label' } };
    expect(messages(def)).toEqual(['/output/label: "nodes.clasify.output.label" reads nodes.clasify, and there is no node "clasify"']);
  });

  test('a misspelt field is a type error', () => {
    const def = ticketTriage();
    def.output = { label: { $expr: 'nodes.classify.output.lable' } };
    expect(messages(def)[0]).toContain('/output/label: "nodes.classify.output.lable": No such key: lable');
  });

  test('a node inside a block cannot be read from outside it', () => {
    const def = ticketTriage();
    def.output = { $expr: 'nodes.relevance.output' };
    expect(messages(def)[0]).toContain('which is inside another block');
  });

  test('a node cannot read the map it sits inside', () => {
    const def = ticketTriage();
    const map = def.nodes[3] as Extract<WorkflowDefinition['nodes'][number], { type: 'map' }>;
    map.block.output = { $expr: 'nodes.score.output' };
    expect(messages(def)[0]).toContain('reads nodes.score from inside it');
  });

  test('cycles are reported with the nodes involved', () => {
    const def: WorkflowDefinition = {
      ...ticketTriage(),
      nodes: [
        { id: 'a', type: 'value', value: { $expr: 'nodes.b.output' } },
        { id: 'b', type: 'value', value: { $expr: 'nodes.a.output' } },
      ],
      output: { $expr: 'nodes.a.output' },
    };
    expect(messages(def).some((message) => message.includes('these nodes wait for each other: a → b → a'))).toBe(true);
  });

  test('a loop variable is only in scope inside its map', () => {
    const def = ticketTriage();
    def.output = { $expr: 'doc.id' };
    expect(messages(def)[0]).toContain('reads "doc", which is not in scope here');
  });

  test("CEL's type names are not variables: `type(x) == string` reads only x", () => {
    const def = ticketTriage();
    def.output = { $expr: "type(input.ticket.text) == string ? 'text' : (type(input.ticket.text) == int ? 'number' : 'other')" };
    expect(messages(def)).toEqual([]);
    def.output = { $expr: 'type(strings) == string' };
    expect(messages(def)[0]).toContain('reads "strings", which is not in scope here');
  });

  test('ids are unique across the whole workflow, nested blocks included', () => {
    const def = ticketTriage();
    const route = def.nodes[4] as Extract<WorkflowDefinition['nodes'][number], { type: 'branch' }>;
    route.cases[0]!.block.nodes[0]!.id = 'classify';
    expect(messages(def).some((message) => message.includes('node id "classify" is used twice'))).toBe(true);
  });

  test('a condition must be a boolean', () => {
    const def = ticketTriage();
    (def.nodes[0] as { when: unknown }).when = { $expr: 'input.ticket.text' };
    expect(messages(def)[0]).toContain('is a string; a condition must be a bool');
  });

  test('numbers are doubles, as CEL maps JSON', () => {
    const def = ticketTriage();
    def.output = { $expr: 'nodes.score.output[0].score + 1' };
    expect(messages(def)).toEqual([]);
    const typed = ticketTriage();
    typed.nodes.push({ id: 'n', type: 'value', value: 1, outputSchema: { type: 'number' } });
    typed.output = { $expr: 'nodes.n.output + 1' };
    expect(messages(typed)[0]).toContain('no such overload: double + int');
  });

  test('structure: missing fields and unknown types', () => {
    const def = { ...ticketTriage(), nodes: [{ id: 'x', type: 'teleport' }, { id: 'y', type: 'llm', prompt: 'hi' }], output: null };
    expect(messages(def)).toEqual([
      '/nodes/0/type: "teleport" is not a node type; use one of value, llm, tool, branch, map, repeat, guard, human_input, wait, wait_event, emit_event, wait_group, dedupe, collect',
      '/nodes/1/model: an llm node needs a model',
    ]);
  });

  test('an inline workflow tool is validated as a workflow, with paths into it', () => {
    const def = ticketTriage();
    const route = def.nodes[4] as Extract<WorkflowDefinition['nodes'][number], { type: 'branch' }>;
    (route.cases[0]!.block.nodes[0] as { tool: unknown }).tool = {
      type: 'workflow',
      name: 'inner',
      workflow: { schemaVersion: 1, name: 'inner', inputSchema: { type: 'object' }, nodes: [], output: { $expr: 'nodes.nope.output' } },
    };
    expect(messages(def)).toEqual(['/nodes/4/cases/0/block/nodes/0/tool/workflow/output: "nodes.nope.output" reads nodes.nope, and there is no node "nope"']);
  });

  test("a workflow's name and an agent tool's agent's follow one rule, and junction.* is reserved", () => {
    expect(messages({ ...ticketTriage(), name: 'junction.triage' })).toEqual([
      '/name: name may not start "junction.": those are junction\'s own',
    ]);
    const def = ticketTriage();
    const route = def.nodes[4] as Extract<WorkflowDefinition['nodes'][number], { type: 'branch' }>;
    (route.cases[0]!.block.nodes[0] as { tool: unknown }).tool = { type: 'agent', name: 'helper', agent: { name: 'Helper', model: 'm' } };
    expect(messages(def)).toEqual([
      '/nodes/4/cases/0/block/nodes/0/tool/agent/name: name must be lower-case letters, digits, ".", "_" or "-", starting with a letter or digit',
    ]);
  });
});

describe('repeat', () => {
  const repeat = (node: Record<string, unknown>, output: unknown = { $expr: 'nodes.poll.output' }) =>
    ({
      kind: 'workflow',
      schemaVersion: 1,
      name: 'polling',
      inputSchema: { type: 'object' },
      nodes: [
        {
          id: 'poll',
          type: 'repeat',
          maxIterations: 5,
          block: { nodes: [{ id: 'check', type: 'value', value: { $expr: 'iteration' } }], output: { $expr: 'nodes.check.output' } },
          until: { $expr: 'nodes.check.output == 2' },
          ...node,
        },
      ],
      output,
    }) as unknown as WorkflowDefinition;

  test('until reads the block it ends, and iteration and previous are in scope inside', () => {
    expect(messages(repeat({}))).toEqual([]);
    expect(messages(repeat({ until: { $expr: 'iteration >= 1 && previous != null' } }))).toEqual([]);
    expect(messages(repeat({ as: 'last', initial: { n: 0 }, until: { $expr: 'last != null' } }))).toEqual([]);
  });

  test('until is a condition, and iteration is an int', () => {
    expect(messages(repeat({ until: { $expr: 'nodes.check.output' } }))).toEqual([]);
    expect(messages(repeat({ until: { $expr: "'done'" } }))).toEqual(['/nodes/0/until: "\'done\'" is a string; a condition must be a bool']);
    expect(messages(repeat({ until: { $expr: 'iteration == 2.0' } }))[0]).toContain('/nodes/0/until');
  });

  test('iteration and the block are out of scope outside it, and the block cannot read the repeat', () => {
    expect(messages(repeat({}, { $expr: 'iteration' }))).toEqual(['/output: "iteration" reads "iteration", which is not in scope here']);
    expect(messages(repeat({}, { $expr: 'nodes.check.output' }))[0]).toContain('which is inside another block');
    const self = repeat({ block: { nodes: [{ id: 'check', type: 'value', value: { $expr: 'nodes.poll.output' } }], output: null } });
    expect(messages(self)[0]).toContain('reads nodes.poll from inside it');
  });

  test('structure: until, maxIterations, as, intervalMs and onMax', () => {
    expect(messages(repeat({ until: undefined, maxIterations: 0, as: 'index', intervalMs: -1, onMax: 'stop' }))).toEqual([
      '/nodes/0/until: a repeat needs until: the condition that ends it',
      '/nodes/0/maxIterations: maxIterations is a whole number from 1 to 1000',
      '/nodes/0/as: as names the previous output: an identifier that is not input, nodes, run, index, iteration or event',
      '/nodes/0/intervalMs: intervalMs is whole milliseconds, zero or more',
      '/nodes/0/onMax: onMax is "fail" or "return"',
    ]);
    expect(messages(repeat({ maxIterations: 1001 }))).toEqual(['/nodes/0/maxIterations: maxIterations is a whole number from 1 to 1000']);
  });

  test('the repeat waits for what its block and until read from outside', () => {
    const def = repeat({ until: { $expr: 'nodes.check.output == nodes.limit.output' } });
    def.nodes.unshift({ id: 'limit', type: 'value', value: 2 });
    expect(messages(def)).toEqual([]);
    expect(analyze(def).analysis.deps.get('poll')).toEqual(['limit']);
  });
});

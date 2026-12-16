import { describe, expect, test } from 'bun:test';
import { ExpressionError, evaluateExpression, evaluateValue, parseTemplate, referencesOf } from '../src/index.js';

const scope = {
  input: { ticket: { text: 'export 500s', channel: 'web' } },
  nodes: { docs: { output: [{ id: 'a', score: 0.9 }, { id: 'b', score: 0.2 }], error: null } },
  run: { id: 'run_1', startedAt: '2026-10-11T09:00:00.000Z', tenantId: 'ten_1' },
};

describe('expressions', () => {
  test('evaluate to plain JSON: numbers, lists and maps', () => {
    expect(evaluateExpression('nodes.docs.output.filter(d, d.score > 0.5)', scope)).toEqual([{ id: 'a', score: 0.9 }]);
    expect(evaluateExpression('size(nodes.docs.output)', scope)).toBe(2);
    expect(evaluateExpression("{'n': size(input.ticket.text)}", scope)).toEqual({ n: 11 });
    expect(evaluateExpression('x + 1.0', { x: 2 })).toBe(3);
  });

  test('index is an integer, for indexing lists', () => {
    expect(evaluateExpression('items[index]', { items: ['a', 'b'], index: 1 })).toBe('b');
  });

  test('junction functions: coalesce, groupBy, json', () => {
    expect(evaluateExpression("coalesce(x, 'none')", { x: null })).toBe('none');
    expect(evaluateExpression("groupBy(items, 'k')", { items: [{ k: 'a' }, { k: 'b' }, { k: 'a' }] })).toEqual({ a: [{ k: 'a' }, { k: 'a' }], b: [{ k: 'b' }] });
    expect(evaluateExpression("json({'a': 1})", {})).toBe('{"a":1}');
  });

  test('sum adds a list of numbers, the fan-in of a map', () => {
    expect(evaluateExpression('sum(nodes.each.output)', { nodes: { each: { output: [1.5, 2, 3.25] } } })).toBe(6.75);
    expect(evaluateExpression('sum(items.map(i, i.v))', { items: [{ v: 1 }, { v: 2 }] })).toBe(3);
    expect(evaluateExpression('sum([])', {})).toBe(0);
    expect(() => evaluateExpression("sum([1.0, 'two'])", {})).toThrow(ExpressionError);
  });

  test('max and min take numbers or strings, and say null for nothing', () => {
    const items = [{ v: 3 }, { v: 1.5 }, { v: 7 }];
    expect(evaluateExpression('max(items.map(i, i.v))', { items })).toBe(7);
    expect(evaluateExpression('min(items.map(i, i.v))', { items })).toBe(1.5);
    expect(evaluateExpression("max(['pear', 'apple'])", {})).toBe('pear');
    expect(evaluateExpression('max([1, 4, 2])', {})).toBe(4);
    expect(evaluateExpression('min([])', {})).toBeNull();
    expect(() => evaluateExpression("max([1.0, 'two'])", {})).toThrow(ExpressionError);
  });

  test('looseEq compares the way a filter typed by a person means it', () => {
    const input = { n: 5, flag: true, s: 'Web', tags: ['a', 'b'], gone: null };
    const eq = (expression: string) => evaluateExpression(expression, { input });
    expect(eq('looseEq(input.n, "5.0")')).toBe(true);
    expect(eq('looseEq("5", input.n)')).toBe(true);
    expect(eq('looseEq(input.n, "five")')).toBe(false);
    expect(eq('looseEq(input.n, "")')).toBe(false);
    expect(eq('looseEq(input.flag, "true")')).toBe(true);
    expect(eq('looseEq(input.flag, "True")')).toBe(false);
    expect(eq('looseEq(input.s, "Web")')).toBe(true);
    expect(eq('looseEq(input.s, "web")')).toBe(false);
    expect(eq('looseEq(input.tags, \'["a","b"]\')')).toBe(true);
    expect(eq('looseEq(input.gone, "null")')).toBe(false);
    expect(eq('looseEq(input.n, 5)')).toBe(true);
  });

  test('looseCmp orders numbers, numeric strings and dates, and is null for the rest', () => {
    const cmp = (expression: string) => evaluateExpression(expression, { input: { n: 5, at: '2026-10-14T10:00:00Z', word: 'soon' } });
    expect(cmp('looseCmp(input.n, "10")')).toBe(-1);
    expect(cmp('looseCmp("10", input.n) == 1')).toBe(true);
    expect(cmp('looseCmp(input.n, "5.0")')).toBe(0);
    expect(cmp('looseCmp(input.at, "2026-10-01")')).toBe(1);
    expect(cmp('looseCmp(input.word, "3")')).toBeNull();
    expect(cmp('looseCmp(input.n, "3") == 1')).toBe(true);
  });

  test('oneOf takes a list, a JSON array in a string, or a comma list', () => {
    const one = (expression: string) => evaluateExpression(expression, { input: { channel: 'email', n: 2 } });
    expect(one('oneOf(input.channel, "web, email, ")')).toBe(true);
    expect(one('oneOf(input.channel, \'["web","email"]\')')).toBe(true);
    expect(one('oneOf(input.channel, ["web", "chat"])')).toBe(false);
    expect(one('oneOf(input.n, "1, 2.0")')).toBe(true);
  });

  test('distinct keeps the first of each value, compared as JSON', () => {
    expect(evaluateExpression("distinct(['a', 'b', 'a'])", {})).toEqual(['a', 'b']);
    expect(evaluateExpression('distinct(items)', { items: [{ k: 1 }, { k: 2 }, { k: 1 }] })).toEqual([{ k: 1 }, { k: 2 }]);
    expect(evaluateExpression('size(distinct(items.map(i, i.user)))', { items: [{ user: 'x' }, { user: 'y' }, { user: 'x' }] })).toBe(2);
  });

  test('a runtime failure is an ExpressionError naming the expression', () => {
    expect(() => evaluateExpression('input.missing.deeper', { input: {} })).toThrow(ExpressionError);
  });

  test('references: nodes named by dot or index, free identifiers, and macro variables left out', () => {
    const refs = referencesOf("nodes.a.output.filter(d, d.score > nodes['b'].output) + [input.x, doc.y]");
    expect([...refs.nodes].sort()).toEqual(['a', 'b']);
    expect([...refs.identifiers].sort()).toEqual(['doc', 'input']);
  });
});

describe('templates', () => {
  test('split into text and expressions, respecting braces and quotes', () => {
    expect(parseTemplate('Hi ${input.name}!')).toEqual([
      { kind: 'text', text: 'Hi ' },
      { kind: 'expr', expr: 'input.name' },
      { kind: 'text', text: '!' },
    ]);
    expect(parseTemplate("${ {'a': '}'}.a }")).toEqual([{ kind: 'expr', expr: "{'a': '}'}.a" }]);
    expect(() => parseTemplate('oops ${input.name')).toThrow(ExpressionError);
  });

  test('interpolate as text, or keep the type when the template is one expression', () => {
    expect(evaluateValue({ $tpl: 'Classify:\n${input.ticket.text}' }, scope)).toBe('Classify:\nexport 500s');
    expect(evaluateValue({ $tpl: '${nodes.docs.output}' }, scope)).toEqual(scope.nodes.docs.output);
    expect(evaluateValue({ $tpl: 'n=${size(nodes.docs.output)} ${nodes.docs.error}' }, scope)).toBe('n=2 ');
  });

  test('values: literals stay, expressions anywhere in the tree are replaced', () => {
    expect(evaluateValue({ query: { $expr: 'input.ticket.text' }, limit: 5, tags: [{ $expr: 'run.id' }] }, scope)).toEqual({
      query: 'export 500s',
      limit: 5,
      tags: ['run_1'],
    });
  });
});

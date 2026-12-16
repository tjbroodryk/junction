import { Environment, parse } from '@marcbachmann/cel-js';

/**
 * CEL, as junction uses it.
 *
 * JSON numbers are doubles, which is how the CEL spec maps JSON, so `x + 1.0`
 * and not `x + 1`. The type checker sees JSON Schema numbers as doubles too,
 * so what passes at submit is what runs. `index` and `iteration` are the
 * integers, because they count.
 */

export class ExpressionError extends Error {
  constructor(
    readonly expression: string,
    message: string,
  ) {
    super(message);
    this.name = 'ExpressionError';
  }
}

/** The functions junction adds to CEL. Registered on every environment, typed or not. */
function withFunctions(env: Environment): Environment {
  return env
    .registerFunction('coalesce(dyn, dyn): dyn', (a: unknown, b: unknown) => (a === null || a === undefined ? b : a))
    .registerFunction('groupBy(list, string): map', (list: unknown[], key: string) => {
      const groups = new Map<string, unknown[]>();
      for (const item of list) {
        const value = item instanceof Map ? item.get(key) : (item as Record<string, unknown> | null)?.[key];
        const group = String(fromCel(value));
        groups.set(group, [...(groups.get(group) ?? []), item]);
      }
      return groups;
    })
    .registerFunction('json(dyn): string', (value: unknown) => JSON.stringify(fromCel(value)))
    // A double, as JSON numbers are; an int in the list (an `index`, say) counts as its value.
    .registerFunction('sum(list): double', (list: unknown[]) =>
      list.reduce<number>((total, item) => {
        if (typeof item === 'number') return total + item;
        if (typeof item === 'bigint') return total + Number(item);
        throw new Error(`sum() takes numbers, not ${item === null ? 'null' : typeof item}`);
      }, 0),
    )
    .registerFunction('max(list): dyn', (list: unknown[]) => extreme('max', list))
    .registerFunction('min(list): dyn', (list: unknown[]) => extreme('min', list))
    // Equal as JSON, so `{a: 1}` twice is one value; the first of each is kept, in order.
    .registerFunction('distinct(list): list', (list: unknown[]) => {
      const seen = new Set<string>();
      return list.filter((item) => {
        const key = JSON.stringify(fromCel(item) ?? null);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    })
    // Loose filter comparisons, for workflows converted from a runner that compares that way. `==` stays strict.
    .registerFunction('looseEq(dyn, dyn): bool', (a: unknown, b: unknown) => looseEq(fromCel(a), fromCel(b)))
    // An int, so `looseCmp(x, '5') == 1` checks; null when either side has no order.
    .registerFunction('looseCmp(dyn, dyn): dyn', (a: unknown, b: unknown) => {
      const left = comparable(fromCel(a));
      const right = comparable(fromCel(b));
      if (Number.isNaN(left) || Number.isNaN(right)) return null;
      return left < right ? -1n : left > right ? 1n : 0n;
    })
    .registerFunction('oneOf(dyn, dyn): bool', (value: unknown, list: unknown) => {
      const plain = fromCel(value);
      return listOf(fromCel(list)).some((item) => looseEq(plain, item));
    });
}

/**
 * Equal the way a person typing a filter means it: a number against a
 * numeric string by value (`5` and `"5.0"`), a boolean against its text
 * (`true` and `"true"`), an object or list against its JSON. Strings are
 * exact and case-sensitive. Null on either side is never equal, as a missing
 * field fails an `equals` filter.
 */
function looseEq(a: unknown, b: unknown): boolean {
  if (a === null || a === undefined || b === null || b === undefined) return false;
  if (typeof a === 'string' && typeof b !== 'string') return looseEq(b, a);
  if (typeof b === 'string') {
    if (typeof a === 'string') return a === b;
    if (typeof a === 'number') return b.trim() !== '' && Number(b) === a;
    if (typeof a === 'boolean') return String(a) === b;
    return JSON.stringify(a) === b;
  }
  return JSON.stringify(a) === JSON.stringify(b);
}

/** A number, a numeric string's number, or a date string's epoch ms; NaN for anything else. */
function comparable(value: unknown): number {
  if (typeof value === 'number') return value;
  if (typeof value !== 'string' || value.trim() === '') return Number.NaN;
  const trimmed = value.trim();
  const number = Number(trimmed);
  return Number.isNaN(number) ? Date.parse(trimmed) : number;
}

/** A list as given, or a string holding a JSON array or comma-separated values. */
function listOf(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string') return [value];
  const trimmed = value.trim();
  if (trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return parsed;
    } catch {
      // Not JSON after all: a comma list that happens to start with a bracket.
    }
  }
  return trimmed
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '');
}

/**
 * The largest or smallest of a list of numbers, or of strings. Null for an
 * empty list, the way a reducer over nothing has no answer; a mix of kinds
 * throws rather than picking an order between them.
 */
function extreme(which: 'max' | 'min', list: unknown[]): number | string | null {
  if (list.length === 0) return null;
  const numbers = list.every((item) => typeof item === 'number' || typeof item === 'bigint');
  const strings = list.every((item) => typeof item === 'string');
  if (!numbers && !strings) throw new Error(`${which}() takes a list of numbers or a list of strings`);
  const values = numbers ? list.map(Number) : (list as string[]);
  return values.reduce((best, value) => ((which === 'max' ? value > best : value < best) ? value : best));
}

const runtime = withFunctions(new Environment({ unlistedVariablesAreDyn: true, homogeneousAggregateLiterals: false }));
const programs = new Map<string, (context: Record<string, unknown>) => unknown>();

function program(expression: string): (context: Record<string, unknown>) => unknown {
  let compiled = programs.get(expression);
  if (!compiled) {
    try {
      compiled = runtime.parse(expression) as unknown as (context: Record<string, unknown>) => unknown;
    } catch (error) {
      throw new ExpressionError(expression, firstLine(error));
    }
    programs.set(expression, compiled);
  }
  return compiled;
}

/** Evaluates `expression` against `variables`, which are plain JSON apart from `index` and `iteration`. */
export function evaluateExpression(expression: string, variables: Record<string, unknown>): unknown {
  const context: Record<string, unknown> = { ...variables };
  if (typeof context.index === 'number') context.index = BigInt(context.index);
  if (typeof context.iteration === 'number') context.iteration = BigInt(context.iteration);
  try {
    return fromCel(program(expression)(context));
  } catch (error) {
    if (error instanceof ExpressionError) throw error;
    throw new ExpressionError(expression, firstLine(error));
  }
}

/** Back to JSON: integers to numbers, maps to objects. */
export function fromCel(value: unknown): unknown {
  if (typeof value === 'bigint') return Number(value);
  if (value instanceof Map) return Object.fromEntries([...value].map(([key, item]) => [String(key), fromCel(item)]));
  if (Array.isArray(value)) return value.map(fromCel);
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Uint8Array) return Buffer.from(value).toString('base64');
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fromCel(item)]));
  }
  return value;
}

/** A variable's type for the checker: a CEL type name, or a nested object of field types. */
export type CelDeclaration = string | { [field: string]: CelDeclaration };

/**
 * Type-checks `expression` with these variables declared, without running it.
 * Undeclared identifiers are errors, so a misspelt node or field is caught.
 */
export function checkExpression(
  expression: string,
  declarations: Record<string, CelDeclaration>,
): { valid: true; type: string } | { valid: false; message: string } {
  const env = withFunctions(new Environment({ homogeneousAggregateLiterals: false }));
  for (const [name, declaration] of Object.entries(declarations)) {
    if (typeof declaration === 'string') env.registerVariable(name, declaration);
    else env.registerVariable({ name, schema: declaration as Record<string, string> });
  }
  try {
    const result = env.check(expression) as { valid: boolean; type?: string; error?: Error };
    if (result.valid) return { valid: true, type: String(result.type ?? 'dyn') };
    return { valid: false, message: firstLine(result.error) };
  } catch (error) {
    return { valid: false, message: firstLine(error) };
  }
}

const MACROS = new Set(['map', 'filter', 'exists', 'all', 'exists_one']);

/** What an expression reads: the nodes it names and the other free identifiers. */
export interface References {
  nodes: Set<string>;
  identifiers: Set<string>;
}

export function referencesOf(expression: string): References {
  let ast: unknown;
  try {
    ast = parse(expression).ast;
  } catch (error) {
    throw new ExpressionError(expression, firstLine(error));
  }
  const found: References = { nodes: new Set(), identifiers: new Set() };
  walk(ast, new Set(), found);
  return found;
}

interface AstNode {
  op: string;
  args: unknown;
}

function isAst(value: unknown): value is AstNode {
  return value !== null && typeof value === 'object' && 'op' in value;
}

function walk(node: unknown, bound: Set<string>, found: References): void {
  if (Array.isArray(node)) {
    for (const item of node) walk(item, bound, found);
    return;
  }
  if (!isAst(node)) return;
  const args = node.args as unknown[];

  if (node.op === 'id') {
    const name = node.args as string;
    if (!bound.has(name)) found.identifiers.add(name);
    return;
  }
  // `nodes.x` and `nodes['x']` name a node.
  if ((node.op === '.' || node.op === '[]') && isAst(args[0]) && args[0].op === 'id' && args[0].args === 'nodes' && !bound.has('nodes')) {
    const key = node.op === '.' ? args[1] : isAst(args[1]) && args[1].op === 'value' ? args[1].args : undefined;
    if (typeof key === 'string') {
      found.nodes.add(key);
      return;
    }
  }
  // A macro binds its first argument for the rest: `items.filter(d, d.score > 0.5)`.
  if (node.op === 'rcall' && MACROS.has(args[0] as string)) {
    walk(args[1], bound, found);
    const macroArgs = args[2] as unknown[];
    const variable = macroArgs[0];
    if (isAst(variable) && variable.op === 'id') {
      const inner = new Set(bound).add(variable.args as string);
      for (const arg of macroArgs.slice(1)) walk(arg, inner, found);
      return;
    }
  }
  walk(args, bound, found);
}

function firstLine(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.split('\n')[0] ?? message;
}

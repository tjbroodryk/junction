import type { WorkflowValue } from '@junction/shared/v1';
import { ExpressionError, evaluateExpression, fromCel } from './cel.js';

export function isExpr(value: unknown): value is { $expr: string } {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && typeof (value as { $expr?: unknown }).$expr === 'string' && Object.keys(value).length === 1;
}

export function isTpl(value: unknown): value is { $tpl: string } {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && typeof (value as { $tpl?: unknown }).$tpl === 'string' && Object.keys(value).length === 1;
}

export type TemplatePart = { kind: 'text'; text: string } | { kind: 'expr'; expr: string };

/**
 * `"Hello ${input.name}!"` into its parts. The scan respects quotes and
 * nested braces, so `${ {'a': 1}.a }` and `${ "}" }` are one expression each.
 */
export function parseTemplate(template: string): TemplatePart[] {
  const parts: TemplatePart[] = [];
  let text = '';
  let i = 0;
  while (i < template.length) {
    if (template[i] === '$' && template[i + 1] === '{') {
      const end = closingBrace(template, i + 2);
      if (end < 0) throw new ExpressionError(template, `"\${" at ${i} is never closed`);
      if (text) parts.push({ kind: 'text', text });
      text = '';
      const expr = template.slice(i + 2, end).trim();
      if (!expr) throw new ExpressionError(template, `empty "\${}" at ${i}`);
      parts.push({ kind: 'expr', expr });
      i = end + 1;
      continue;
    }
    text += template[i];
    i += 1;
  }
  if (text) parts.push({ kind: 'text', text });
  return parts;
}

function closingBrace(text: string, from: number): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = from; i < text.length; i += 1) {
    const char = text[i];
    if (quote) {
      if (char === '\\') i += 1;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") quote = char;
    else if (char === '{') depth += 1;
    else if (char === '}') {
      if (depth === 0) return i;
      depth -= 1;
    }
  }
  return -1;
}

/** Every expression in a value, with the JSON Pointer (relative to the value) it sits at. */
export function expressionsIn(value: unknown, pointer = ''): { pointer: string; expression: string }[] {
  if (isExpr(value)) return [{ pointer, expression: value.$expr }];
  if (isTpl(value)) {
    return parseTemplate(value.$tpl)
      .filter((part) => part.kind === 'expr')
      .map((part) => ({ pointer, expression: part.expr }));
  }
  if (Array.isArray(value)) return value.flatMap((item, index) => expressionsIn(item, `${pointer}/${index}`));
  if (value !== null && typeof value === 'object') {
    return Object.entries(value).flatMap(([key, item]) => expressionsIn(item, `${pointer}/${escapePointer(key)}`));
  }
  return [];
}

/** What expressions see. `locals` holds loop variables, `index`, and `event` for a `match`. */
export interface EvaluationScope {
  input: unknown;
  nodes: Record<string, { output: unknown; error: { kind: string; message: string } | null }>;
  run: { id: string; startedAt: string; tenantId: string };
  locals?: Record<string, unknown>;
}

/** A value with every expression and template replaced by what it evaluates to. */
export function evaluateValue(value: WorkflowValue | undefined, scope: EvaluationScope): unknown {
  if (value === undefined) return undefined;
  const variables = { input: scope.input, nodes: scope.nodes, run: scope.run, ...scope.locals };
  return evaluateWith(value, variables);
}

function evaluateWith(value: unknown, variables: Record<string, unknown>): unknown {
  if (isExpr(value)) return evaluateExpression(value.$expr, variables);
  if (isTpl(value)) {
    const parts = parseTemplate(value.$tpl);
    // Exactly one `${…}` and nothing else keeps the value's type.
    const [only] = parts;
    if (parts.length === 1 && only?.kind === 'expr') return evaluateExpression(only.expr, variables);
    return parts
      .map((part) => {
        if (part.kind === 'text') return part.text;
        const result = evaluateExpression(part.expr, variables);
        if (result === null || result === undefined) return '';
        return typeof result === 'string' ? result : JSON.stringify(fromCel(result));
      })
      .join('');
  }
  if (Array.isArray(value)) return value.map((item) => evaluateWith(item, variables));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, evaluateWith(item, variables)]));
  }
  return value;
}

export function escapePointer(segment: string): string {
  return segment.replaceAll('~', '~0').replaceAll('/', '~1');
}

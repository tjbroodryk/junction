import type { WorkflowValue } from '@junction/shared/v1';

const CEL = Symbol.for('junction.sdk.cel');
const TPL = Symbol.for('junction.sdk.tpl');

/** A CEL expression whose value has type `T`. Compiles to `{ "$expr": "…" }`. */
export interface Expr<T> {
  readonly [CEL]: string;
  /** Carries `T` for inference; never set. */
  readonly __type?: T;
}

/**
 * A typed reference: `w.input.ticket.text`, `classify.output.label`. Reading a
 * property gives another reference, and the whole thing compiles to the CEL
 * path it names. No user code runs at run time; a reference is only text.
 */
export type Ref<T> = Expr<T> &
  (T extends readonly (infer E)[]
    ? { readonly [index: number]: Ref<E> }
    : T extends Record<string, unknown>
      ? { readonly [K in keyof T]-?: Ref<T[K]> }
      : unknown);

/** A string template: `w.t\`Hi ${w.input.name}\``. Compiles to `{ "$tpl": "…" }`. */
export interface Template {
  readonly [TPL]: string;
}

/**
 * What a builder argument accepts for a value of type `T`: the literal, an
 * expression of that type, a template where `T` is a string, or an object or
 * list built of those.
 */
export type In<T> =
  | T
  | Expr<T>
  | (T extends string ? Template : never)
  | (T extends readonly (infer E)[] ? In<E>[] : never)
  | (T extends Record<string, unknown> ? { [K in keyof T]: In<T[K]> } : never);

/**
 * The type a builder value produces once evaluated: a reference's value, a
 * template's string, and objects and lists of those all the way down. How a
 * block's returned value becomes the type of its output.
 */
export type Out<V> = V extends Expr<infer T>
  ? T
  : V extends Template
    ? string
    : V extends readonly (infer E)[]
      ? Out<E>[]
      : V extends Record<string, unknown>
        ? { [K in keyof V]: Out<V[K]> }
        : V;

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function ref<T>(cel: string): Ref<T> {
  return new Proxy({ [CEL]: cel } as object, {
    get(_target, property) {
      if (property === CEL) return cel;
      // Not a thenable, not a primitive: `await` and string coercion leave it alone.
      if (typeof property === 'symbol' || property === 'then') return undefined;
      if (property === 'toJSON') return () => ({ $expr: cel });
      if (/^\d+$/.test(property)) return ref(`${cel}[${property}]`);
      return ref(IDENTIFIER.test(property) ? `${cel}.${property}` : `${cel}[${JSON.stringify(property)}]`);
    },
  }) as Ref<T>;
}

export function expr<T>(cel: string): Expr<T> {
  return { [CEL]: cel } as Expr<T>;
}

export function isExpr(value: unknown): value is Expr<unknown> {
  return value !== null && (typeof value === 'object' || typeof value === 'function') && CEL in (value as object);
}

export function isTemplate(value: unknown): value is Template {
  return value !== null && typeof value === 'object' && TPL in value;
}

/** The CEL for anything a helper accepts: an expression's text, or a literal written as CEL. */
export function celOf(value: unknown): string {
  if (isExpr(value)) return value[CEL];
  if (isTemplate(value)) throw new Error('A template is a string value, not an expression; use it as a builder argument, not inside a $ helper');
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'string') return JSON.stringify(value);
  // JSON numbers are CEL doubles, so a literal is written as one: `0.5`, `3.0`.
  if (typeof value === 'number') return Number.isInteger(value) ? `${value}.0` : String(value);
  if (typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return `[${value.map(celOf).join(', ')}]`;
  if (typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>).map(([key, item]) => `${JSON.stringify(key)}: ${celOf(item)}`).join(', ')}}`;
  }
  throw new Error(`${typeof value} cannot be written as CEL`);
}

/** A builder argument as it goes into the definition. */
export function compileValue(value: unknown): WorkflowValue {
  if (isExpr(value)) return { $expr: value[CEL] };
  if (isTemplate(value)) return { $tpl: value[TPL] };
  if (value === undefined) return null;
  if (Array.isArray(value)) return value.map(compileValue);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, compileValue(item)]));
  }
  return value as WorkflowValue;
}

/** `w.t`: literal text stays text, everything interpolated becomes a `${…}`. */
export function template(strings: TemplateStringsArray, ...values: unknown[]): Template {
  let text = strings[0] ?? '';
  values.forEach((value, index) => {
    if (typeof value === 'string' && !value.includes('${')) text += value;
    else text += `\${${celOf(value)}}`;
    text += strings[index + 1] ?? '';
  });
  return { [TPL]: text } as Template;
}

/**
 * Names for macro variables (`list.filter(_x0, …)`), by nesting depth, so the
 * same workflow always compiles to the same JSON and so the same version.
 */
let depth = 0;

export function withVariable<R>(fn: (variable: string) => R): R {
  const variable = `_x${depth}`;
  depth += 1;
  try {
    return fn(variable);
  } finally {
    depth -= 1;
  }
}

import { celOf, expr, ref, withVariable, type Expr, type In, type Ref } from './expr.js';

/**
 * Operators and functions, because JavaScript cannot overload `==`. Each
 * compiles to CEL; `$.cel` takes CEL directly for anything not covered here.
 */
export const $ = {
  // The first argument decides the type, so comparing a label to a value it can never hold is an error.
  eq: <T>(a: In<T>, b: In<NoInfer<T>>): Expr<boolean> => binary(a, '==', b),
  neq: <T>(a: In<T>, b: In<NoInfer<T>>): Expr<boolean> => binary(a, '!=', b),
  gt: (a: In<number> | In<string>, b: In<number> | In<string>): Expr<boolean> => binary(a, '>', b),
  gte: (a: In<number> | In<string>, b: In<number> | In<string>): Expr<boolean> => binary(a, '>=', b),
  lt: (a: In<number> | In<string>, b: In<number> | In<string>): Expr<boolean> => binary(a, '<', b),
  lte: (a: In<number> | In<string>, b: In<number> | In<string>): Expr<boolean> => binary(a, '<=', b),

  and: (...terms: In<boolean>[]): Expr<boolean> => expr(terms.map((term) => `(${celOf(term)})`).join(' && ')),
  or: (...terms: In<boolean>[]): Expr<boolean> => expr(terms.map((term) => `(${celOf(term)})`).join(' || ')),
  not: (term: In<boolean>): Expr<boolean> => expr(`!(${celOf(term)})`),

  in: <T>(value: In<T>, list: In<NoInfer<T>[]>): Expr<boolean> => binary(value, 'in', list),
  isNull: (value: unknown): Expr<boolean> => expr(`(${celOf(value)}) == null`),
  has: (field: Ref<unknown>): Expr<boolean> => expr(`has(${celOf(field)})`),
  ifElse: <T>(condition: In<boolean>, then: In<T>, otherwise: In<T>): Expr<T> =>
    expr(`(${celOf(condition)}) ? (${celOf(then)}) : (${celOf(otherwise)})`),
  coalesce: <T>(value: In<T | null>, fallback: In<T>): Expr<T> => expr(`coalesce(${celOf(value)}, ${celOf(fallback)})`),

  add: (a: In<number>, b: In<number>): Expr<number> => binary(a, '+', b),
  sub: (a: In<number>, b: In<number>): Expr<number> => binary(a, '-', b),
  mul: (a: In<number>, b: In<number>): Expr<number> => binary(a, '*', b),
  div: (a: In<number>, b: In<number>): Expr<number> => binary(a, '/', b),
  concat: (...parts: In<string>[]): Expr<string> => expr(parts.map((part) => `(${celOf(part)})`).join(' + ')),

  size: (value: In<unknown[]> | In<string> | In<Record<string, unknown>>): Expr<number> => expr(`size(${celOf(value)})`),
  filter: <T>(list: In<T[]>, keep: (item: Ref<T>) => In<boolean>): Expr<T[]> =>
    withVariable((variable) => expr(`(${celOf(list)}).filter(${variable}, ${celOf(keep(ref<T>(variable)))})`)),
  map: <T, U>(list: In<T[]>, each: (item: Ref<T>) => In<U>): Expr<U[]> =>
    withVariable((variable) => expr(`(${celOf(list)}).map(${variable}, ${celOf(each(ref<T>(variable)))})`)),
  exists: <T>(list: In<T[]>, test: (item: Ref<T>) => In<boolean>): Expr<boolean> =>
    withVariable((variable) => expr(`(${celOf(list)}).exists(${variable}, ${celOf(test(ref<T>(variable)))})`)),
  all: <T>(list: In<T[]>, test: (item: Ref<T>) => In<boolean>): Expr<boolean> =>
    withVariable((variable) => expr(`(${celOf(list)}).all(${variable}, ${celOf(test(ref<T>(variable)))})`)),
  groupBy: <T>(list: In<T[]>, key: string): Expr<Record<string, T[]>> => expr(`groupBy(${celOf(list)}, ${JSON.stringify(key)})`),
  /** The total of a list of numbers: a map's results, fanned back in. */
  sum: (list: In<number[]>): Expr<number> => expr(`sum(${celOf(list)})`),
  /** Null for an empty list. */
  max: <T extends number | string>(list: In<T[]>): Expr<T | null> => expr(`max(${celOf(list)})`),
  min: <T extends number | string>(list: In<T[]>): Expr<T | null> => expr(`min(${celOf(list)})`),
  /** The first of each value, in order, compared as JSON. */
  distinct: <T>(list: In<T[]>): Expr<T[]> => expr(`distinct(${celOf(list)})`),
  /** Loose filter equality: `5` equals `"5.0"`, `true` equals `"true"`. `eq` stays strict. */
  looseEq: (a: In<unknown>, b: In<unknown>): Expr<boolean> => expr(`looseEq(${celOf(a)}, ${celOf(b)})`),
  /** -1, 0 or 1 over numbers, numeric strings and dates; null when either has no order. */
  looseCmp: (a: In<unknown>, b: In<unknown>): Expr<-1 | 0 | 1 | null> => expr(`looseCmp(${celOf(a)}, ${celOf(b)})`),
  /** `looseEq` against any of a list, a JSON array in a string, or a comma list. */
  oneOf: (value: In<unknown>, list: In<unknown[]> | In<string>): Expr<boolean> => expr(`oneOf(${celOf(value)}, ${celOf(list)})`),
  json: (value: unknown): Expr<string> => expr(`json(${celOf(value)})`),

  /** CEL written by hand, with the type it produces. Checked against the schemas when the workflow is validated. */
  cel: <T>(source: string): Expr<T> => expr<T>(source),
};

function binary<T>(a: unknown, operator: string, b: unknown): Expr<T> {
  return expr(`(${celOf(a)}) ${operator} (${celOf(b)})`);
}

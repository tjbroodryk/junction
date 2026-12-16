import { z } from 'zod';

/**
 * How a variable is read, the same way everywhere.
 *
 * Each subsystem declares the variables it reads as a zod shape and
 * `readEnv` parses the environment against it: unset or blank means the
 * default, anything set is checked, and a value that does not parse stops
 * the boot naming the variable. A typo that quietly runs as the default is
 * found a week later, in an incident.
 *
 * What zod cannot say on its own, one variable needing another, is checked
 * after the parse by the subsystem that knows (`needed`).
 */
export type Env = NodeJS.ProcessEnv;

/** The value, trimmed; unset or blank is `undefined`. Every field starts here. */
const given = z.preprocess((value) => (typeof value === 'string' ? value.trim() || undefined : undefined), z.string().optional());

/** A string, or nothing. */
export const text = () => given;

/** A string that must be there. The message follows the variable's name. */
export const required = (message = 'is not set') =>
  given.transform((value, ctx) => (value === undefined ? refuse(ctx, message) : value));

/** A finite number greater than zero. */
export const positive = (fallback: number) => numeric(fallback, (n) => n > 0, 'greater than zero');

/** A finite number of zero or more. */
export const nonNegative = (fallback: number) => numeric(fallback, (n) => n >= 0, 'zero or more');

/** A finite number greater than zero, or null when unset. */
export const optionalPositive = () => numeric(null, (n) => n > 0, 'greater than zero');

/** `on` or `off`. */
export const onOff = (fallback: boolean) =>
  given.transform((value, ctx) => {
    if (value === undefined) return fallback;
    if (value === 'on') return true;
    if (value === 'off') return false;
    return refuse(ctx, `is "${value}"; it is on or off`);
  });

/** One of a closed set. */
export const oneOf = <const T extends readonly [string, ...string[]]>(values: T, fallback: T[number]) =>
  given.transform((value, ctx): T[number] => {
    if (value === undefined) return fallback;
    if (values.includes(value)) return value;
    return refuse(ctx, `must be ${values.join(', ')}, not "${value}"`);
  });

/** A comma list, each item trimmed, blanks dropped. */
export const commaList = () => given.transform((value) => (value ?? '').split(',').map((item) => item.trim()).filter(Boolean));

/**
 * The environment against a shape. Throws one error naming every variable
 * that failed, so a boot with two wrong settings is fixed in one go.
 */
export function readEnv<S extends z.ZodRawShape>(shape: S, env: Env): z.output<z.ZodObject<S>> {
  const result = z.object(shape).safeParse(env);
  if (!result.success) throw new Error(result.error.issues.map((issue) => `${issue.path.join('.')} ${issue.message}`).join('\n'));
  return result.data;
}

/** The value, trimmed, for the checks that depend on another variable. */
export function trimmed(env: Env, name: string): string | undefined {
  const value = env[name]?.trim();
  return value ? value : undefined;
}

/** The value, or a boot refused saying who needed it (`JUNCTION_SCHEDULER=redis needs REDIS_URL`). */
export function needed(env: Env, name: string, by: string): string {
  const value = trimmed(env, name);
  if (!value) throw new Error(`${by} needs ${name}`);
  return value;
}

function numeric<F>(fallback: F, ok: (n: number) => boolean, expected: string) {
  return given.transform((value, ctx): number | F => {
    if (value === undefined) return fallback;
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || !ok(parsed)) return refuse(ctx, `is "${value}"; it is a number ${expected}`);
    return parsed;
  });
}

function refuse(ctx: z.RefinementCtx, message: string): never {
  ctx.addIssue({ code: 'custom', message });
  return z.NEVER;
}

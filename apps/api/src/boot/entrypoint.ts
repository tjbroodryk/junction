import type { INestApplication, Type } from '@nestjs/common';
import type { AppRoles } from './roles.js';

/**
 * - `service`: part of the one Nest app the process serves, and keeps
 *   the process alive.
 * - `job`: runs once, before any service, with no app of its own unless it
 *   builds one; the process exits after the jobs when no service was asked for.
 */
export type EntrypointMode = 'service' | 'job';

export interface EntrypointContext {
  /** Every entrypoint this pod was asked to run. */
  readonly names: ReadonlySet<string>;
  readonly env: NodeJS.ProcessEnv;
}

/** Services implement `configure` and `boot`; jobs implement `run`. All optional. */
export interface EntrypointHandler {
  /** After the app is created, before it listens. */
  configure?(app: INestApplication, ctx: EntrypointContext): void | Promise<void>;
  /** Once the app is listening. */
  boot?(app: INestApplication, ctx: EntrypointContext): void | Promise<void>;
  /** A job's work. */
  run?(ctx: EntrypointContext): void | Promise<void>;
}

export interface EntrypointOptions {
  /** Unique; also the `--<name>` flag. */
  name: string;
  /** `service` by default. */
  mode?: EntrypointMode;
  /** Jobs run lowest first. */
  priority?: number;
  /**
   * What this entrypoint turns on in the app. The process's app has the
   * union of every requested entrypoint's roles, so `--http --dispatcher`
   * is one app that serves the API and dispatches wakes.
   */
  roles?: Partial<AppRoles>;
}

export interface RegisteredEntrypoint {
  handler: Type<EntrypointHandler>;
  options: Required<EntrypointOptions>;
}

const registry = new Map<string, RegisteredEntrypoint>();

/**
 * Registers an entrypoint. A decorator only runs when its file is imported,
 * so every `*.entrypoint.ts` is imported from `entrypoints.ts`.
 */
export function Entrypoint(nameOrOptions: string | EntrypointOptions) {
  const options = typeof nameOrOptions === 'string' ? { name: nameOrOptions } : nameOrOptions;
  if (!/^[a-z][a-z-]*$/.test(options.name)) throw new Error(`Entrypoint name "${options.name}" must be lower-case words joined by dashes`);

  return <T extends Type<EntrypointHandler>>(target: T): void => {
    const existing = registry.get(options.name);
    if (existing && existing.handler !== target) {
      throw new Error(`Entrypoint "${options.name}" is already registered by ${existing.handler.name}`);
    }
    registry.set(options.name, {
      handler: target,
      options: { name: options.name, mode: options.mode ?? 'service', priority: options.priority ?? 0, roles: options.roles ?? {} },
    });
  };
}

export function getEntrypoint(name: string): RegisteredEntrypoint | undefined {
  return registry.get(name);
}

export function listEntrypoints(): readonly RegisteredEntrypoint[] {
  return [...registry.values()];
}

/** The named entrypoints, or an error naming the first unknown one and the ones there are. */
export function resolveEntrypoints(names: readonly string[]): RegisteredEntrypoint[] {
  return names.map((name) => {
    const entrypoint = registry.get(name);
    if (!entrypoint) throw new Error(`Unknown entrypoint "${name}". There are: ${[...registry.keys()].sort().join(', ')}`);
    return entrypoint;
  });
}

/**
 * Every entrypoint, imported for its `@Entrypoint` registration: a decorator
 * runs only when its file is imported. A new entrypoint is a
 * `<name>.entrypoint.ts` in `entrypoints/` and an import here.
 */
import './entrypoints/migrate.entrypoint.js';
import './entrypoints/sweep.entrypoint.js';
import './entrypoints/http.entrypoint.js';
import './entrypoints/internal.entrypoint.js';
import './entrypoints/dispatcher.entrypoint.js';

/** What a pod runs when it is asked for nothing: one server that migrates as it starts. */
export const DEFAULT_ENTRYPOINTS = ['migrate', 'http'] as const;

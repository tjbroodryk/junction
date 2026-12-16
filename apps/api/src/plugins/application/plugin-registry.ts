import type { CachePlugin, NamedPlugin, PluginSpec, ResolvedPlugin } from '@junction/shared/v1';
import { DefinitionInvalid } from '../../kernel/index.js';

/**
 * The plugins this install defines, by name, and the one decision that
 * uses them: what a run's `plugins` names mean. One set per deployment for
 * now; `tenantId` is the seam tenant-defined plugins will resolve through.
 */
export class PluginRegistry {
  constructor(private readonly plugins: Record<string, PluginSpec> = {}) {}

  /** `metadata` is the root run's: what a cache plugin's `scopeFrom` reads. */
  resolve(_tenantId: string, names: readonly string[], metadata: Record<string, unknown>, at = '/plugins'): ResolvedPlugin[] {
    const problems = names.flatMap((name, index) =>
      this.plugins[name] ? [] : [{ path: `${at}/${index}`, message: `there is no plugin "${name}" in this install${this.known()}` }],
    );
    if (problems.length > 0) throw new DefinitionInvalid(problems);
    const kinds = new Set<string>();
    return names.map((name, index) => {
      const spec = this.plugins[name] as PluginSpec;
      // Two of a kind would contradict each other with no rule for which wins.
      if (kinds.has(spec.kind)) throw new DefinitionInvalid([{ path: `${at}/${index}`, message: `a run takes one ${spec.kind} plugin; "${name}" is a second` }]);
      kinds.add(spec.kind);
      switch (spec.kind) {
        case 'cache':
          return { ...spec, name, scope: cacheScope(spec, metadata) };
        default:
          return { ...spec, name };
      }
    });
  }

  list(): NamedPlugin[] {
    return Object.entries(this.plugins).map(([name, spec]) => ({ ...spec, name }));
  }

  private known(): string {
    const names = Object.keys(this.plugins);
    return names.length > 0 ? `; it has ${names.join(', ')}` : '; it defines none';
  }
}

/** Each `scopeFrom` key and the metadata's value for it, or `null` when one is missing. */
function cacheScope(plugin: CachePlugin, metadata: Record<string, unknown>): Record<string, unknown> | null {
  const scope: Record<string, unknown> = {};
  for (const key of plugin.scopeFrom ?? []) {
    if (!Object.hasOwn(metadata, key) || metadata[key] === undefined) return null;
    scope[key] = metadata[key];
  }
  return scope;
}

export const PLUGIN_REGISTRY = Symbol('PluginRegistry');

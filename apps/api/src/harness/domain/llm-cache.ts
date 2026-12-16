import type { CachePlugin, ResolvedCachePlugin, ResolvedPlugin, UIMessage } from '@junction/shared/v1';
import type { UIMessageChunk } from 'ai';
import { canonicalHash } from '../../kernel/index.js';

/** A day, unless the plugin says otherwise. */
export const DEFAULT_CACHE_TTL_SECONDS = 86_400;

/**
 * One model turn as it streamed, to be streamed again. The chunks rather
 * than the finished message, so a hit goes down exactly the path a live
 * call does: transcript, stream log, tool calls, structured output.
 */
export interface CachedTurn {
  chunks: UIMessageChunk[];
  finishReason: 'stop' | 'tool-calls';
  /** The model that answered first, and what it cost then. A hit costs nothing. */
  modelId: string;
  inputTokens: number;
  outputTokens: number;
}

/**
 * What makes two calls the same call: everything the model is sent, and the
 * run's scope. Message ids and metadata are left out (they differ between
 * conversations that say the same thing); the tenant is not in here because
 * it is a column of its own, so no key can collide across tenants. Canonical,
 * so a tool schema written with its keys in another order is the same tool.
 */
export function cacheKey(call: {
  scope: Record<string, unknown>;
  modelId: string;
  system?: string;
  messages: readonly UIMessage[];
  tools: unknown;
  settings: unknown;
  outputSchema: unknown;
}): string {
  return canonicalHash({
    scope: call.scope,
    model: call.modelId,
    system: call.system ?? null,
    messages: call.messages.map((message) => ({ role: message.role, parts: message.parts })),
    tools: call.tools ?? null,
    settings: call.settings ?? null,
    outputSchema: call.outputSchema ?? null,
  });
}

export function expiry(plugin: CachePlugin, now: Date): Date {
  return new Date(now.getTime() + (plugin.ttlSeconds ?? DEFAULT_CACHE_TTL_SECONDS) * 1_000);
}

/** The run's cache plugin, if it opted into one and its scope could be read. */
export function cachePluginOf(plugins: readonly ResolvedPlugin[] | undefined): (ResolvedCachePlugin & { scope: Record<string, unknown> }) | null {
  const plugin = plugins?.find((candidate) => candidate.kind === 'cache');
  return plugin?.kind === 'cache' && plugin.scope !== null ? { ...plugin, scope: plugin.scope } : null;
}

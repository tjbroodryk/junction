import type { FallbackPlugin, FallbackTrigger } from '@junction/shared/v1';
import { ErrorKind } from '../../harness/domain/classify-error.js';
import type { RunError } from '../../harness/domain/frame.js';

export const DEFAULT_ATTEMPTS_PER_MODEL = 2;
export const DEFAULT_TRIGGERS: FallbackTrigger[] = ['outage', 'rate_limit'];
export const DEFAULT_BREAKER = { failures: 5, windowMs: 60_000, cooldownMs: 120_000 };

/** The provider is down, rather than the request being wrong. */
const OUTAGE_KINDS = new Set<string>([ErrorKind.ProviderUnavailable, ErrorKind.Transport, ErrorKind.EmptyStream, ErrorKind.Unknown]);

/** Which trigger an error is, if any. */
export function triggerOf(error: Pick<RunError, 'kind'> | null | undefined): FallbackTrigger | null {
  if (!error) return null;
  if (OUTAGE_KINDS.has(error.kind)) return 'outage';
  if (error.kind === ErrorKind.ProviderRateLimited) return 'rate_limit';
  if (error.kind === ErrorKind.ContextOverflow) return 'context_overflow';
  return null;
}

/** What the last attempt ran on, as recorded on the frame. */
export interface LastAttempt {
  modelId: string;
  /** Attempts so far on that model, the last included. */
  attemptsOnModel: number;
  error: RunError | null | undefined;
}

/**
 * The model this attempt runs on, and how many attempts that makes on it.
 *
 * `candidates` is the chain in order (the turn's model, then the plugin's)
 * with the models the turn cannot use already taken out. A pure function of
 * what the frame recorded, so a resumed frame decides as its predecessor
 * would have.
 */
export function nextModel(plugin: FallbackPlugin | null, candidates: string[], last: LastAttempt | null, windows?: Map<string, number>): { modelId: string; attemptsOnModel: number } {
  const first = candidates[0] as string;
  if (!last) return { modelId: first, attemptsOnModel: 1 };
  const stay = { modelId: last.modelId, attemptsOnModel: last.attemptsOnModel + 1 };
  if (!plugin) return stay;

  const trigger = triggerOf(last.error);
  const triggers = plugin.on ?? DEFAULT_TRIGGERS;
  if (!trigger || !triggers.includes(trigger)) return stay;
  if (trigger !== 'context_overflow' && last.attemptsOnModel < (plugin.attemptsPerModel ?? DEFAULT_ATTEMPTS_PER_MODEL)) return stay;

  const after = candidates.slice(candidates.indexOf(last.modelId) + 1);
  const window = windows?.get(last.modelId) ?? 0;
  // An overflow is only cured by more room; anything else by any next model.
  const next = trigger === 'context_overflow' ? after.find((id) => (windows?.get(id) ?? 0) > window) : after[0];
  return next ? { modelId: next, attemptsOnModel: 1 } : stay;
}

/** Attempts the frame needs to get through the whole chain. */
export function attemptsFor(plugin: FallbackPlugin): number {
  return (plugin.attemptsPerModel ?? DEFAULT_ATTEMPTS_PER_MODEL) * (plugin.models.length + 1);
}

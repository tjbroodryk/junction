import { BACKOFF_STRATEGIES, type RetryPolicy } from '@junction/shared/v1';

/**
 * The default: five attempts, 10s then 30s then 90s, capped at five minutes.
 *
 * The first two retries stay close together so a brief provider spike is
 * ridden out on the same model; a run with the `fallback` plugin moves to
 * the next model after two. Matches what ran in production before this
 * harness existed.
 */
export const DEFAULT_RETRY: Required<RetryPolicy> = {
  maxAttempts: 5,
  initialDelayMs: 10_000,
  maxDelayMs: 5 * 60_000,
  maxDurationMs: 30 * 60_000,
  strategy: 'exponential',
  multiplier: 3,
};

export const NO_RETRY: Required<RetryPolicy> = {
  maxAttempts: 1,
  initialDelayMs: 0,
  maxDelayMs: 0,
  maxDurationMs: 0,
  strategy: 'fixed',
  multiplier: 1,
};

export function resolveRetry(policy: RetryPolicy | undefined): Required<RetryPolicy> {
  return { ...DEFAULT_RETRY, ...(policy ?? {}) };
}

/**
 * How long to wait before attempt `attempt + 1`, given `attempt` just failed.
 *
 * The default is base three rather than two because the cases worth
 * retrying — a 529, a dropped stream — tend to clear in tens of seconds, and
 * two retries ten seconds apart followed by a long one covers that better
 * than a geometric crawl. Jitter is a pure function of the attempt so a
 * replay computes the same delay; it exists to spread a batch, not to be
 * random.
 */
export function backoffMs(policy: Required<RetryPolicy>, attempt: number): number {
  const n = Math.max(0, attempt - 1);
  const base =
    policy.strategy === 'fixed'
      ? policy.initialDelayMs
      : policy.strategy === 'linear'
        ? policy.initialDelayMs * (n + 1)
        : policy.initialDelayMs * policy.multiplier ** n;
  const capped = Math.min(base, policy.maxDelayMs);
  const jitter = Math.round(capped * 0.1 * ((attempt * 7919) % 100)) / 100;
  return capped + jitter;
}

/** What is wrong with a policy a caller sent, or null. Unset fields are fine: they take the defaults. */
export function retryPolicyProblem(policy: unknown): string | null {
  if (typeof policy !== 'object' || policy === null || Array.isArray(policy)) return '`retry` must be an object.';
  const { strategy, multiplier, maxAttempts, ...durations } = policy as Record<string, unknown>;
  if (strategy !== undefined && !(BACKOFF_STRATEGIES as readonly unknown[]).includes(strategy)) {
    return `\`retry.strategy\` must be one of ${BACKOFF_STRATEGIES.join(', ')}.`;
  }
  if (multiplier !== undefined && (typeof multiplier !== 'number' || !(multiplier >= 1))) {
    return '`retry.multiplier` must be a number of at least 1.';
  }
  if (maxAttempts !== undefined && (!Number.isInteger(maxAttempts) || (maxAttempts as number) < 1)) {
    return '`retry.maxAttempts` must be a whole number of at least 1.';
  }
  for (const field of ['initialDelayMs', 'maxDelayMs', 'maxDurationMs', 'retryAfterMs']) {
    const value = durations[field];
    if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value) || value < 0)) {
      return `\`retry.${field}\` must be a non-negative number of milliseconds.`;
    }
  }
  return null;
}

/** Whether another attempt is allowed after `attempt` failed at `elapsedMs` in. */
export function mayRetry(
  policy: Required<RetryPolicy>,
  attempt: number,
  elapsedMs: number,
): boolean {
  if (attempt >= policy.maxAttempts) return false;
  if (policy.maxDurationMs > 0 && elapsedMs >= policy.maxDurationMs) return false;
  return true;
}

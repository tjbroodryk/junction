/**
 * Outage failures per model, counted across every run, for the fallback
 * plugin's breaker. Shared state rather than a frame's, on purpose: the
 * point is that the hundredth run to hit a dead provider skips it at once
 * instead of spending two attempts finding out.
 */
export interface ModelHealth {
  /** Whether the breaker for `key` is open at `now`. */
  isOpen(key: string, now: Date): Promise<boolean>;
  /** Counts an outage; opens the breaker for `cooldownMs` at `failures` inside `windowMs`. */
  recordOutage(key: string, now: Date, breaker: { failures: number; windowMs: number; cooldownMs: number }): Promise<void>;
}

export const MODEL_HEALTH = Symbol('ModelHealth');

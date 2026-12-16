import { TakeOutcome } from './verdict.js';

/**
 * Rate limits as GCRA, the generic cell rate algorithm in its virtual
 * scheduling form, and concurrency limits as a count.
 *
 * A rate key keeps one number, `tat`: the time (epoch ms) at which everything
 * booked on it so far would have been paid for at the key's rate. One unit
 * costs `T = refillPeriodMs / refillAmount` of it, and `τ = capacity · T` is
 * the burst. A take of `c` sets `tat := max(tat, now) + c·T` and may run at
 * `tat − τ`. That admits exactly what a token bucket of the same capacity and
 * rate would, at most `capacity + rate · w` in any window `w`, but a take is
 * never refused for capacity: it is booked a time. A `tat` at or before now
 * is a full bucket; null is one never taken from, also full.
 *
 * Several keys on one step book at the latest of their times, `s`, and each
 * advances as if the take arrived at `s`: `max(tat, s) + c·T`. Exact for every
 * key, if a little conservative for a key whose own time came sooner.
 *
 * A booking is only made up to the key's horizon ahead. Past it nothing is
 * booked: the step queues, and the drain books the queue in fair order as the
 * horizon reaches it. That keeps first-come-first-served to the horizon.
 *
 * A concurrency key (`returnsOnRelease`) counts what is in use against its
 * capacity; a release gives the whole take back.
 *
 * The SQL for a single take (`rate-limit-store.sql.ts`) is this, inline: keep the
 * two in step. `test/limits/gcra.test.ts` holds this to the limit.
 */

export interface KeyPolicy {
  capacity: number;
  refillAmount: number;
  refillPeriodMs: number;
  returnsOnRelease: boolean;
  /** How far ahead a take may be booked. */
  horizonMs: number;
}

export interface KeyState {
  /** Epoch ms; null for a key never taken from. Rate keys only. */
  tat: number | null;
  /** Concurrency keys only. */
  inUse: number;
}

/** What one key costs on one take, with the policy that governs it. */
export interface PolicedCost {
  resourceKey: string;
  cost: number;
  /** Null for an unpoliced key: never limited, never booked. */
  policy: KeyPolicy | null;
}

export type Booking =
  /** Booked to run at `at` (epoch ms, at or after now). `states` are each policed key's after it. */
  | { outcome: TakeOutcome.Granted; at: number; states: Map<string, KeyState> }
  /** Nothing booked: `resourceKey` cannot have it within its horizon, or has no slot free. Worth asking again at `readyAt`. */
  | { outcome: TakeOutcome.Throttled; resourceKey: string; readyAt: number }
  | { outcome: TakeOutcome.Impossible; resourceKey: string; cost: number; capacity: number };

/** Ask again in a day: a key that never refills, or a concurrency key full until something is released. */
export const NOT_SOON_MS = 86_400_000;

/** Horizons for a policy that does not set one, by the key's owner kind. */
export const DEFAULT_HORIZON_MS = { tenant: 30_000, platform: 2_000 } as const;

/**
 * A unit's cost on a key that never refills. Policies refuse a rate key like
 * that, but one can still be in the table; it gets its capacity and then,
 * near enough, never another unit. Finite so the arithmetic stays exact and
 * a give-back still works.
 */
export const NEVER_REFILLS_UNIT_MS = 1e9;

/** What one unit costs a rate key, in ms. */
export function emissionMs(policy: Pick<KeyPolicy, 'refillAmount' | 'refillPeriodMs'>): number {
  return policy.refillAmount > 0 ? policy.refillPeriodMs / policy.refillAmount : NEVER_REFILLS_UNIT_MS;
}

export const EMPTY: KeyState = { tat: null, inUse: 0 };

/** Books `costs` all or nothing, at the earliest time every key allows, given each key's state. */
export function book(now: number, costs: readonly PolicedCost[], states: ReadonlyMap<string, KeyState>): Booking {
  const policed = costs.filter((entry): entry is PolicedCost & { policy: KeyPolicy } => entry.policy !== null);
  const sorted = [...policed].sort((a, b) => a.resourceKey.localeCompare(b.resourceKey));

  const tooBig = sorted.find((entry) => entry.cost > entry.policy.capacity);
  if (tooBig) return { outcome: TakeOutcome.Impossible, resourceKey: tooBig.resourceKey, cost: tooBig.cost, capacity: tooBig.policy.capacity };

  for (const entry of sorted) {
    const state = states.get(entry.resourceKey) ?? EMPTY;
    if (entry.policy.returnsOnRelease && state.inUse + entry.cost > entry.policy.capacity) {
      return { outcome: TakeOutcome.Throttled, resourceKey: entry.resourceKey, readyAt: now + NOT_SOON_MS };
    }
  }

  // Each rate key's own earliest time, then the latest of them.
  let at = now;
  let latest: (PolicedCost & { policy: KeyPolicy }) | null = null;
  for (const entry of sorted) {
    if (entry.policy.returnsOnRelease) continue;
    const t = emissionMs(entry.policy);
    const tat = states.get(entry.resourceKey)?.tat ?? null;
    const slot = Math.max(tat ?? now, now) + entry.cost * t - entry.policy.capacity * t;
    if (slot > at) {
      at = slot;
      latest = entry;
    }
  }

  // Past a key's horizon: nothing booked, and worth asking again once every
  // key's horizon reaches `at`.
  const beyond = sorted.filter((entry) => !entry.policy.returnsOnRelease && at - now > entry.policy.horizonMs);
  if (beyond.length > 0) {
    const shortest = Math.min(...beyond.map((entry) => entry.policy.horizonMs));
    return { outcome: TakeOutcome.Throttled, resourceKey: (latest ?? beyond[0]!).resourceKey, readyAt: at - shortest };
  }

  const next = new Map<string, KeyState>();
  for (const entry of sorted) {
    const state = states.get(entry.resourceKey) ?? EMPTY;
    if (entry.policy.returnsOnRelease) {
      next.set(entry.resourceKey, { ...state, inUse: state.inUse + entry.cost });
    } else {
      next.set(entry.resourceKey, { ...state, tat: Math.max(state.tat ?? at, at) + entry.cost * emissionMs(entry.policy) });
    }
  }
  return { outcome: TakeOutcome.Granted, at, states: next };
}

/**
 * What a settle charges past the reservation: the overage, less what the key
 * refilled over the `elapsedMs` the work ran, so a long call is not charged
 * as though it all landed at the end.
 */
export function owed(policy: KeyPolicy, reserved: number, used: number, elapsedMs: number): number {
  if (policy.returnsOnRelease || used <= reserved) return 0;
  return Math.max(0, used - reserved - Math.max(0, elapsedMs) / emissionMs(policy));
}

/**
 * A key after a settle: `reserved` was booked (0 if the reservation already
 * expired and gave it back), `used` is what the work reports, over
 * `elapsedMs`. Under-use gives the difference back; what is `owed` past it
 * is charged now, as a take that cannot be refused. A concurrency key gives
 * the whole reservation back.
 */
export function settled(now: number, policy: KeyPolicy, state: KeyState, reserved: number, used: number, elapsedMs = 0): KeyState {
  if (policy.returnsOnRelease) return { ...state, inUse: Math.max(0, state.inUse - reserved) };
  const t = emissionMs(policy);
  if (used < reserved) return state.tat === null ? state : { ...state, tat: state.tat - (reserved - used) * t };
  const charge = owed(policy, reserved, used, elapsedMs);
  return charge === 0 ? state : { ...state, tat: Math.max(state.tat ?? now, now) + charge * t };
}

/** What a settle records as charged on a key. */
export function charged(policy: KeyPolicy, reserved: number, used: number, elapsedMs: number): number {
  if (policy.returnsOnRelease) return 0;
  return used <= reserved ? used : reserved + owed(policy, reserved, used, elapsedMs);
}

/**
 * What a take could have at once, now: the bucket's level in token terms.
 * Negative while a rate key is in debt beyond its burst.
 */
export function available(now: number, policy: KeyPolicy, state: KeyState): number {
  if (policy.returnsOnRelease) return policy.capacity - state.inUse;
  const t = emissionMs(policy);
  return Math.min(policy.capacity, policy.capacity - Math.max(0, (state.tat ?? now) - now) / t);
}

/**
 * When booked work may actually go out: its pace, a second clock per rate
 * key that counts what has gone out (`paceTat`), as `tat` counts what was booked.
 *
 * Bookings keep to the policy exactly, but a step goes out when it is woken,
 * and wakes run late by however busy the pods are. Steps late together go
 * out together: a burst at the provider that the bookings never made. Read
 * on the way out, this clock spaces them back to the policy: a step goes at
 * its booked time, or later if more has gone out lately than the policy
 * allows. It never refuses, and an on-time step is never held by it.
 *
 * Settles and refunds move it as they move `tat` (`settledPace`,
 * `refundedPace`), so a key charged by estimate is not held to its estimates.
 */
export function pace(now: number, costs: readonly PolicedCost[], paceTats: ReadonlyMap<string, number | null>): { at: number; paceTats: Map<string, number> } {
  const rate = costs.filter((entry): entry is PolicedCost & { policy: KeyPolicy } => entry.policy !== null && !entry.policy.returnsOnRelease);
  let at = now;
  for (const entry of rate) {
    const t = emissionMs(entry.policy);
    const out = paceTats.get(entry.resourceKey) ?? null;
    at = Math.max(at, Math.max(out ?? now, now) + entry.cost * t - entry.policy.capacity * t);
  }
  const next = new Map<string, number>();
  for (const entry of rate) {
    const out = paceTats.get(entry.resourceKey) ?? null;
    next.set(entry.resourceKey, Math.max(out ?? at, at) + entry.cost * emissionMs(entry.policy));
  }
  return { at, paceTats: next };
}

/**
 * A paced time this close to now counts as now: less than the hop to
 * whoever acts on the answer. Work only takes its place in the pace as it
 * goes; asked earlier, it is told when it could, and nothing is held.
 */
export const GO_WITHIN_MS = 5;

/** A key's pace after a settle of a reservation that went out: as `settled` moves `tat`. */
export function settledPace(now: number, policy: KeyPolicy, paceTat: number | null, reserved: number, used: number, elapsedMs = 0): number | null {
  if (policy.returnsOnRelease) return paceTat;
  const t = emissionMs(policy);
  if (used < reserved) return paceTat === null ? null : paceTat - (reserved - used) * t;
  const charge = owed(policy, reserved, used, elapsedMs);
  return charge === 0 ? paceTat : Math.max(paceTat ?? now, now) + charge * t;
}

/** A key's pace after a refund of a reservation that went out. */
export function refundedPace(policy: KeyPolicy, paceTat: number | null, reserved: number): number | null {
  if (policy.returnsOnRelease || paceTat === null) return paceTat;
  return paceTat - reserved * emissionMs(policy);
}

/** A key after a refund: everything booked goes back. */
export function refunded(policy: KeyPolicy, state: KeyState, reserved: number): KeyState {
  if (policy.returnsOnRelease) return { ...state, inUse: Math.max(0, state.inUse - reserved) };
  return state.tat === null ? state : { ...state, tat: state.tat - reserved * emissionMs(policy) };
}

import type { ReservationId } from '../../kernel/index.js';

/** What one key costs on one take. */
export interface KeyCost {
  resourceKey: string;
  cost: number;
}

export enum TakeOutcome {
  /** Booked: the work may run once `waitMs` has passed. */
  Granted = 'granted',
  /** Not booked: past a key's horizon, or a concurrency key full. `retryAfterMs` says when to ask again. */
  Throttled = 'throttled',
  /** The cost exceeds the bucket's whole capacity. Waiting will never help. */
  Impossible = 'impossible',
  /** Not tried: someone is already queued on `resourceKey`, so this joins the queue. */
  Queued = 'queued',
}

export interface Queued {
  outcome: TakeOutcome.Queued;
  resourceKey: string;
}

export interface Granted {
  outcome: TakeOutcome.Granted;
  reservationId: ReservationId;
  /** Until the work may start, by the database's clock when it was booked; 0 for now. */
  waitMs: number;
  /** What was actually booked, so `settle` can give back exactly. */
  taken: readonly KeyCost[];
  /** True when a replay found the reservation already there and did nothing. */
  replayed: boolean;
}

export interface Throttled {
  outcome: TakeOutcome.Throttled;
  retryAfterMs: number;
  /** The key that refused. Goes on the span; never on a metric label. */
  resourceKey: string;
}

export interface Impossible {
  outcome: TakeOutcome.Impossible;
  resourceKey: string;
  cost: number;
  capacity: number;
}

export type TakeVerdict = Granted | Throttled | Impossible;

export function isGranted(verdict: TakeVerdict): verdict is Granted {
  return verdict.outcome === TakeOutcome.Granted;
}

/**
 * What a call actually used, handed back at settle.
 *
 * A partial map on purpose: a key that is absent settles to zero, which is the
 * right reading for a call that never left the process. The delta —
 * `reserved − actual` — is refunded, and a *negative* delta debits into the
 * negative rather than being refused, because the tokens are already spent and
 * refusing to record a fact is not a policy.
 */
export type ActualUsage = Readonly<Record<string, number>>;

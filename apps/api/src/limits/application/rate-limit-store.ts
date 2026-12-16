import type { ReservationId, TenantId } from '../../kernel/index.js';
import type { KeyState } from '../domain/gcra.js';
import type { LimitSurface } from '../domain/resource-key.js';
import type { ActualUsage, KeyCost, Queued, TakeVerdict } from '../domain/verdict.js';

export interface TakeInput {
  tenantId: TenantId;
  reservationId: ReservationId;
  surface: LimitSurface;
  costs: readonly KeyCost[];
}

/**
 * Where the buckets and reservations live, and where a take is decided.
 * `RateLimiter` is the limiter callers see; it times each call, counts
 * verdicts, and keeps a settle or refund that failed from failing the step.
 * A store throws instead.
 *
 * Every store keeps its own clock for the bookings (the database's `now()`,
 * say), so pods whose clocks disagree still book one key on one timeline.
 * A wait comes back in ms from that clock's now.
 */
export interface RateLimitStore {
  /**
   * `RateLimiter.takeUnlessQueued` without the free case: every cost here is
   * zero or more, and there is at least one.
   */
  take(input: TakeInput, waitKeys: readonly string[]): Promise<TakeVerdict | Queued>;
  /** One tenant's first takes from one advance, booked as one; see `RateLimiter.takeTogether`. */
  takeTogether(inputs: readonly TakeInput[], waitKeys: readonly string[]): Promise<{ waitMs: number } | null>;
  /** The drain's takes in order, stopping after the first `stopKey` refuses; see `RateLimiter.takeMany`. */
  takeMany(inputs: readonly TakeInput[], stopKey: string): Promise<TakeVerdict[]>;
  /**
   * How long until a reservation's work may go out, by its keys' pace
   * (`pace` in gcra.ts), in ms. Once per reservation: asked again, the
   * same time. Zero for one with nothing to space. Several at once, placed
   * in the order given, a wait each.
   */
  pace(reservationIds: readonly ReservationId[]): Promise<number[]>;
  /** The keys it gave capacity back on. Moves the pace too, for work that went out. */
  settle(reservationId: ReservationId, actual: ActualUsage): Promise<string[]>;
  refund(reservationId: ReservationId, lapsed: boolean): Promise<void>;
  listLapsed(limit: number): Promise<{ reservationId: ReservationId; keys: string[] }[]>;
  openKeys(reservationId: ReservationId): Promise<string[] | null>;
  renew(reservationId: ReservationId): Promise<void>;
  pruneSettled(before: Date, limit: number): Promise<number>;
  openReservations(): Promise<number>;
  /** A key's bucket as it stands, and the store's clock to read it by. */
  level(resourceKey: string): Promise<KeyLevel>;
}

export interface KeyLevel {
  /** Null for a key never taken from. */
  state: KeyState | null;
  nowMs: number;
}

export const RATE_LIMIT_STORE = Symbol('RateLimitStore');

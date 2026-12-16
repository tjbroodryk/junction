import { Inject, Injectable, Logger } from '@nestjs/common';
import { instrumented, outcomeRecorder } from '@junction/observability';
import type { ReservationId } from '../../kernel/index.js';
import { Metrics } from '../../observability/metrics.js';
import { EMPTY, available, type KeyPolicy } from '../domain/gcra.js';
import { TakeOutcome, type ActualUsage, type Queued, type TakeVerdict } from '../domain/verdict.js';
import { RATE_LIMIT_STORE, type RateLimitStore, type TakeInput } from './rate-limit-store.js';

export type { TakeInput } from './rate-limit-store.js';

/**
 * The gate, used twice.
 *
 * Deliberately one class rather than one for model calls and one for tools.
 * The same `take`, the same policy table, the same "no policy means no limit"
 * rule covers both surfaces — and having them be literally the same code is
 * what makes it true that a tenant's spending limit and their tool budget
 * behave identically, rather than nearly identically.
 *
 * The unusual half is gating **tool dispatch**. Nothing else does it, for a
 * structural reason: gateways are not in the tool loop, and in-process
 * frameworks are single-tenant. junction sits in the one place where it is
 * possible, and it *books a time* rather than denying — which is the
 * difference between a limit that is useful and one that is annoying.
 *
 * The arithmetic is GCRA; see `limits/domain/gcra.ts`. Where the buckets
 * live is the `RateLimitStore`'s business.
 */
@Injectable()
export class RateLimiter {
  private readonly logger = new Logger(RateLimiter.name);

  constructor(@Inject(RATE_LIMIT_STORE) private readonly store: RateLimitStore) {}

  /**
   * Books every key or none of them, at the earliest time they all allow.
   *
   * `reservationId` is the frame attempt's, so a replay lands on the same id
   * and finds its booking rather than booking twice.
   *
   * A key with no matching policy is unpoliced: it is not booked, gets no
   * row, is left out of the reservation, and always passes; when no key has a
   * policy there is no reservation at all, and a settle or refund of the id is
   * a no-op. That is the deliberate opposite of `AccessGuard`'s stance, and the
   * reason is that the key space is open — failing closed here would mean a
   * caller denies itself service with a typo and a newly added model is
   * unusable until six policy rows land behind it.
   */
  async take(input: TakeInput): Promise<TakeVerdict> {
    const verdict = await this.takeUnlessQueued(input, []);
    if (verdict.outcome === TakeOutcome.Queued) throw new Error('A take with no keys to wait behind came back queued.');
    return verdict;
  }

  /**
   * `take`, unless someone is already queued on one of `keys`: then nothing
   * is taken and the key is named, for the caller to join the queue there. A
   * step's own ask goes through here; the drain, booking for the queue
   * itself, uses `takeMany`. A replay is answered first, queue or no queue.
   */
  async takeUnlessQueued(input: TakeInput, keys: readonly string[]): Promise<TakeVerdict | Queued> {
    // A zero cost is a report-only claim: it books nothing, but a policed key
    // still makes it wait while the key is in debt, and is reserved so the
    // settle can charge what it used.
    const priced = input.costs.filter((entry) => entry.cost >= 0);
    if (priced.length === 0) {
      // Nothing to take. No round trip, no latency.
      return { outcome: TakeOutcome.Granted, reservationId: input.reservationId, waitMs: 0, taken: [], replayed: false };
    }

    const verdict = await instrumented(
      'limiter.take',
      {
        'limit.surface': input.surface,
        'limit.keys': priced.length,
        // On the span, where a tenant id costs nothing. Never on a label.
        'tenant.id': input.tenantId.value,
      },
      outcomeRecorder(Metrics.RateLimitTakeDuration, { surface: input.surface }),
      async (span) => {
        const decided = await this.store.take({ ...input, costs: priced }, keys);
        span.set({ 'limit.outcome': outcomeOf(decided) });
        return decided;
      },
    );
    Metrics.RateLimitDecisions.inc({ surface: input.surface, verdict: verdict.outcome });
    return verdict;
  }

  /**
   * Several steps' first takes, from one advance, booked as one: a
   * reservation each, one time for all. Null when they cannot all go
   * together that way (a replay among them, someone queued, a key that
   * cannot have the sum): nothing was taken, and each takes on its own.
   */
  async takeTogether(inputs: readonly TakeInput[], keys: readonly string[]): Promise<{ waitMs: number } | null> {
    const together = await instrumented(
      'limiter.take_together',
      { 'limit.requests': inputs.length },
      outcomeRecorder(Metrics.RateLimitTakeBatchDuration, {}),
      async (span) => {
        const decided = await this.store.takeTogether(inputs, keys);
        span.set({ 'limit.outcome': decided ? 'together' : 'apart' });
        return decided;
      },
    );
    if (together) for (const input of inputs) Metrics.RateLimitDecisions.inc({ surface: input.surface, verdict: TakeOutcome.Granted });
    return together;
  }

  /**
   * `take` for each input in order: the drain's bookings for its queue.
   * Stops after the first that `stopKey` cannot have within its horizon, so
   * the result is a prefix of `inputs`, one verdict each; the rest were not
   * tried. Each is the take it would have been alone, replays included.
   */
  async takeMany(inputs: readonly TakeInput[], stopKey: string): Promise<TakeVerdict[]> {
    if (inputs.length === 0) return [];
    const verdicts = await instrumented(
      'limiter.take_many',
      { 'limit.requests': inputs.length, 'limit.stop_key': stopKey },
      outcomeRecorder(Metrics.RateLimitTakeBatchDuration, {}),
      async (span) => {
        const decided = await this.store.takeMany(inputs, stopKey);
        span.set({ 'limit.tried': decided.length });
        return decided;
      },
    );
    for (const [index, verdict] of verdicts.entries()) Metrics.RateLimitDecisions.inc({ surface: inputs[index]!.surface, verdict: verdict.outcome });
    return verdicts;
  }

  /**
   * How long each reservation's work should still wait before it goes out,
   * by its keys' pace, so work woken late together does not go out in a
   * burst the bookings never made: in ms, in the order given, each placed
   * against the ones before it. Asked as the work is about to go out. A
   * store that cannot answer says go: the booking already kept the limit.
   */
  async pace(reservationIds: readonly ReservationId[]): Promise<number[]> {
    if (reservationIds.length === 0) return [];
    try {
      return await instrumented(
        'limiter.pace',
        { 'limit.requests': reservationIds.length },
        outcomeRecorder(Metrics.RateLimitPaceDuration, {}),
        () => this.store.pace(reservationIds),
      );
    } catch (error) {
      this.logger.warn(`Could not pace ${reservationIds.length} reservation(s): ${String(error)}`);
      return reservationIds.map(() => 0);
    }
  }

  /**
   * Reconciles a reservation against what the call really used.
   *
   * Never refuses; see `settleStatement`. Absent keys settle to zero, which is
   * the right reading for a call that never left the process. Returns the
   * keys it gave capacity back on, the only ones with a queue worth draining.
   */
  async settle(reservationId: ReservationId, actual: ActualUsage): Promise<string[] | null> {
    try {
      return await this.store.settle(reservationId, actual);
    } catch (error) {
      // Not rethrown. The work is done and the tokens are spent either way;
      // failing the step because the accounting write failed would turn a
      // bookkeeping problem into a customer-visible one. The lease sweeper is
      // the backstop — it refunds anything left unsettled.
      this.logger.error(
        `Could not settle ${reservationId.value}: ${String(error)}. The lease sweeper will close it.`,
      );
      return null;
    }
  }

  /**
   * Gives everything back, for work that never happened.
   *
   * A denied tool call, a cancelled step, a call superseded by `?force=true`.
   * That denial and error are separate states rather than a shared "failed" is
   * precisely so this decision can be made without guessing: an error means it
   * ran, a denial means it did not.
   */
  async refund(reservationId: ReservationId, lapsed = false): Promise<void> {
    try {
      await this.store.refund(reservationId, lapsed);
    } catch (error) {
      this.logger.error(`Could not refund ${reservationId.value}: ${String(error)}`);
    }
  }

  /** Unsettled reservations whose lease has run out, oldest first, with the keys each took. */
  async listLapsed(limit: number): Promise<{ reservationId: ReservationId; keys: string[] }[]> {
    return this.store.listLapsed(limit);
  }

  /** The keys an unsettled reservation took; null if there is none, or it has settled. */
  async openKeys(reservationId: ReservationId): Promise<string[] | null> {
    return this.store.openKeys(reservationId);
  }

  /** Another full lease from now, for a reservation that is still legitimately held. */
  async renew(reservationId: ReservationId): Promise<void> {
    await this.store.renew(reservationId);
  }

  /** The lease ran out with nothing settled: everything goes back, and a late settle is charged in full. */
  async lapse(reservationId: ReservationId): Promise<void> {
    await this.refund(reservationId, true);
    Metrics.RateLimitReservationsLapsed.inc({});
  }

  /**
   * Forgets up to `limit` reservations settled before `before`, oldest first.
   * A settled reservation is read by nothing but a late settle after its lease lapsed,
   * which comes within the work's own deadline, not days later; billing
   * reads `usage_record`.
   */
  async pruneSettled(before: Date, limit: number): Promise<number> {
    return this.store.pruneSettled(before, limit);
  }

  /** For the sweeper's gauge, and for the conformance suite's closing check. */
  async openReservations(): Promise<number> {
    return this.store.openReservations();
  }

  /**
   * What a take could have on `resourceKey` at once, under `policy`. A key
   * never taken against has a full bucket, which is what the take would
   * compute.
   */
  async available(resourceKey: string, policy: KeyPolicy): Promise<number> {
    const { state, nowMs } = await this.store.level(resourceKey);
    return available(nowMs, policy, state ?? EMPTY);
  }
}

/** The span's `limit.outcome`: the verdict, with a replay told apart from a booking. */
function outcomeOf(verdict: TakeVerdict | Queued): string {
  if (verdict.outcome === TakeOutcome.Granted && verdict.replayed) return 'replayed';
  return verdict.outcome;
}

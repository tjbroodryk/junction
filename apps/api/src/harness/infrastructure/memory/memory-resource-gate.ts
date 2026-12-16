import type { Clock } from '../../../kernel/index.js';
import {
  DEFAULT_HORIZON_MS,
  GO_WITHIN_MS,
  available,
  book,
  charged as chargedOn,
  refunded,
  pace,
  refundedPace,
  settled,
  settledPace,
  type KeyPolicy,
  type KeyState,
} from '../../../limits/domain/gcra.js';
import type { PolicySpec } from '../../../limits/domain/policy.js';
import { ownerKind } from '../../../limits/domain/resource-key.js';
import { TakeOutcome } from '../../../limits/domain/verdict.js';
import type {
  LapsedReservation,
  ResourceGate,
  ResourceRequest,
  ResourceVerdict,
} from '../../application/ports.js';
import type { Frame } from '../../domain/frame.js';
import { usageByKey, type ResourceClaim, type Usage } from '../../domain/resources.js';

interface Reservation {
  taken: Record<string, number>;
  notBefore: number;
  leaseUntil: number;
  settled: boolean;
  /** Refunded by the sweeper: a late settle may still come, charged as all overage. */
  leaseLapsed: boolean;
  /** A settle has been applied; at most one is. */
  used: boolean;
  /** When its work went out, by its keys' pace; null until it does. */
  pacedAt: number | null;
}

/** One booking or settle, as the simulation's log reads it. */
export interface LimiterEntry {
  at: number;
  kind: 'take' | 'settle' | 'refund';
  reservationId: string;
  /** Per key: the cost on a take, the amount charged on a settle, the amount returned on a refund. */
  amounts: Record<string, number>;
}

/**
 * The Postgres limiter in memory, for the deterministic simulation: the same
 * `limits/domain/gcra.ts`, so the same bookings, waits, settles and refunds.
 * Policies match keys exactly; the pattern matching is the SQL's own business
 * and tested there. `test/limits/resource-gate-contract.ts` holds the two to the
 * same answers.
 */
export class MemoryResourceGate implements ResourceGate {
  readonly states = new Map<string, KeyState>();
  /** Each rate key's pace: `pace` in gcra.ts. */
  readonly paceTats = new Map<string, number>();
  readonly reservations = new Map<string, Reservation>();
  readonly log: LimiterEntry[] = [];

  constructor(
    private readonly clock: Clock,
    /** By the exact key each governs: no patterns here. */
    readonly policies: Record<string, Omit<PolicySpec, 'pattern'>>,
    private readonly leaseMs = 10 * 60_000,
  ) {}

  async acquire({ frame, claims }: ResourceRequest): Promise<ResourceVerdict> {
    const reservationId = `rsv_${frame.id}_${frame.attempt}`;
    const replay = this.reservations.get(reservationId);
    if (replay) return { outcome: 'granted', reservationId, notBefore: new Date(replay.notBefore) };
    const now = this.clock.now().getTime();

    const costs = claims
      .filter((claim) => claim.estimate >= 0)
      .map((claim) => ({ resourceKey: claim.key, cost: claim.estimate, policy: this.policyOf(claim.key) }));
    const booking = book(now, costs, this.states);
    if (booking.outcome === TakeOutcome.Impossible) {
      return {
        outcome: 'impossible',
        resourceKey: booking.resourceKey,
        message: `${booking.resourceKey} needs ${booking.cost}, more than its capacity of ${booking.capacity}.`,
      };
    }
    if (booking.outcome === TakeOutcome.Throttled)
      return {
        outcome: 'parked',
        readyAt: new Date(Math.max(now + 1, booking.readyAt)),
        resourceKey: booking.resourceKey,
      };

    for (const [key, state] of booking.states) this.states.set(key, state);
    // Every claim, policed or not, so tests can count what a step holds; a
    // settle or refund only moves the policed ones.
    const taken = Object.fromEntries(costs.map((entry) => [entry.resourceKey, entry.cost]));
    this.reservations.set(reservationId, {
      taken,
      notBefore: booking.at,
      leaseUntil: now + this.leaseMs,
      settled: false,
      leaseLapsed: false,
      used: false,
      pacedAt: null,
    });
    this.log.push({ at: booking.at, kind: 'take', reservationId, amounts: taken });
    return { outcome: 'granted', reservationId, notBefore: new Date(booking.at) };
  }

  /** As the SQL: the costs summed, one booking for all, a reservation each; null to take apart. */
  async acquireTogether(
    all: readonly ResourceRequest[],
    _keys: readonly string[],
  ): Promise<{ notBefore: Date; reservationIds: string[] } | null> {
    const ids = all.map(({ frame }) => `rsv_${frame.id}_${frame.attempt}`);
    if (ids.some((id) => this.reservations.has(id))) return null;
    const summed = new Map<string, number>();
    for (const { claims } of all)
      for (const claim of claims)
        if (claim.estimate >= 0)
          summed.set(claim.key, (summed.get(claim.key) ?? 0) + claim.estimate);
    const now = this.clock.now().getTime();
    const booking = book(
      now,
      [...summed].map(([resourceKey, cost]) => ({ resourceKey, cost, policy: this.policyOf(resourceKey) })),
      this.states,
    );
    if (booking.outcome !== TakeOutcome.Granted) return null;
    for (const [key, state] of booking.states) this.states.set(key, state);
    all.forEach(({ claims }, index) => {
      const taken = Object.fromEntries(
        claims.filter((claim) => claim.estimate >= 0).map((claim) => [claim.key, claim.estimate]),
      );
      this.reservations.set(ids[index]!, {
        taken,
        notBefore: booking.at,
        leaseUntil: now + this.leaseMs,
        settled: false,
        leaseLapsed: false,
        used: false,
        pacedAt: null,
      });
      this.log.push({ at: booking.at, kind: 'take', reservationId: ids[index]!, amounts: taken });
    });
    return { notBefore: new Date(booking.at), reservationIds: ids };
  }

  async paceAt(reservationId: string): Promise<Date> {
    const [at] = await this.paceAtMany([reservationId]);
    return at!;
  }

  /** As the stores answer: what may go now goes, and is counted; the rest are told when, with nothing held. */
  async paceAtMany(reservationIds: readonly string[]): Promise<Date[]> {
    const now = this.clock.now().getTime();
    // Moved by the ones not yet due too, so a later one in the batch is told a later time.
    const clocks = new Map<string, number>(this.paceTats);
    return reservationIds.map((reservationId) => {
      const reservation = this.reservations.get(reservationId);
      if (!reservation || reservation.settled || reservation.pacedAt !== null) return new Date(now);
      const costs = Object.entries(reservation.taken).map(([resourceKey, cost]) => ({
        resourceKey,
        cost,
        policy: this.policyOf(resourceKey),
      }));
      const placed = pace(now, costs, clocks);
      for (const [key, out] of placed.paceTats) clocks.set(key, out);
      if (placed.at - now > GO_WITHIN_MS) return new Date(placed.at);
      for (const [key, out] of placed.paceTats) this.paceTats.set(key, out);
      reservation.pacedAt = now;
      return new Date(now);
    });
  }

  async settle(
    reservationId: string,
    claims: readonly ResourceClaim[],
    usage: Usage | null,
  ): Promise<void> {
    const reservation = this.reservations.get(reservationId);
    if (!reservation || reservation.used || (reservation.settled && !reservation.leaseLapsed)) return;
    reservation.settled = true;
    reservation.used = true;
    const now = this.clock.now().getTime();
    const actual = usageByKey(claims, usage);
    const charged: Record<string, number> = {};
    const elapsedMs = now - reservation.notBefore;
    for (const [key, taken] of Object.entries(reservation.taken)) {
      const policy = this.policyOf(key);
      if (!policy) continue;
      // Lapsed: the take was given back already, so everything used is overage.
      const reserved = reservation.leaseLapsed ? 0 : taken;
      const used = actual[key] ?? 0;
      this.states.set(
        key,
        settled(
          now,
          policy,
          this.states.get(key) ?? { tat: null, inUse: 0 },
          reserved,
          used,
          elapsedMs,
        ),
      );
      if (reservation.pacedAt !== null)
        this.setPace(
          key,
          settledPace(now, policy, this.paceTats.get(key) ?? null, reserved, used, elapsedMs),
        );
      charged[key] = chargedOn(policy, reserved, used, elapsedMs);
    }
    this.log.push({ at: now, kind: 'settle', reservationId, amounts: charged });
  }

  async refund(reservationId: string, lapsed = false): Promise<void> {
    const reservation = this.reservations.get(reservationId);
    if (!reservation || reservation.settled) return;
    reservation.settled = true;
    reservation.leaseLapsed = lapsed;
    for (const [key, amount] of Object.entries(reservation.taken)) {
      const policy = this.policyOf(key);
      if (!policy) continue;
      this.states.set(
        key,
        refunded(policy, this.states.get(key) ?? { tat: null, inUse: 0 }, amount),
      );
      if (reservation.pacedAt !== null)
        this.setPace(key, refundedPace(policy, this.paceTats.get(key) ?? null, amount));
    }
    this.log.push({
      at: this.clock.now().getTime(),
      kind: 'refund',
      reservationId,
      amounts: reservation.taken,
    });
  }

  async listLapsed(limit: number): Promise<LapsedReservation[]> {
    const now = this.clock.now().getTime();
    return [...this.reservations]
      .filter(([, reservation]) => !reservation.settled && reservation.leaseUntil <= now)
      .sort(([, a], [, b]) => a.leaseUntil - b.leaseUntil)
      .slice(0, limit)
      .map(([reservationId, reservation]) => ({
        reservationId,
        keys: Object.keys(reservation.taken),
      }));
  }

  async renew(reservationId: string): Promise<void> {
    const reservation = this.reservations.get(reservationId);
    if (reservation && !reservation.settled)
      reservation.leaseUntil = this.clock.now().getTime() + this.leaseMs;
  }

  async lapse(reservationId: string): Promise<void> {
    await this.refund(reservationId, true);
  }

  async openReservation(frame: Frame): Promise<LapsedReservation | null> {
    const reservationId = `rsv_${frame.id}_${frame.attempt}`;
    const reservation = this.reservations.get(reservationId);
    return reservation && !reservation.settled
      ? { reservationId, keys: Object.keys(reservation.taken) }
      : null;
  }

  openReservations(): number {
    return [...this.reservations.values()].filter((reservation) => !reservation.settled).length;
  }

  /** What a take could have at once now, without taking. */
  available(key: string): number {
    const policy = this.policyOf(key);
    return policy
      ? available(
          this.clock.now().getTime(),
          policy,
          this.states.get(key) ?? { tat: null, inUse: 0 },
        )
      : Infinity;
  }

  private setPace(key: string, out: number | null): void {
    if (out === null) this.paceTats.delete(key);
    else this.paceTats.set(key, out);
  }

  private policyOf(key: string): KeyPolicy | null {
    const policy = this.policies[key];
    if (!policy) return null;
    return {
      capacity: policy.capacity,
      refillAmount: policy.refillAmount,
      refillPeriodMs: policy.refillPeriodMs,
      returnsOnRelease: policy.returnsOnRelease ?? false,
      horizonMs: policy.horizonMs ?? DEFAULT_HORIZON_MS[ownerKind(key)],
    };
  }
}

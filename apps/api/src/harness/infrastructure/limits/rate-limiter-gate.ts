import { Inject, Injectable } from '@nestjs/common';
import { CLOCK, ReservationId, TenantId, type Clock } from '../../../kernel/index.js';
import { RateLimiter } from '../../../limits/application/rate-limiter.js';
import { LimitSurface } from '../../../limits/domain/resource-key.js';
import { TakeOutcome, type TakeVerdict } from '../../../limits/domain/verdict.js';
import { Metrics } from '../../../observability/metrics.js';
import type { LapsedReservation, ResourceGate, ResourceRequest, ResourceVerdict } from '../../application/ports.js';
import type { Frame } from '../../domain/frame.js';
import { isModelCall } from '../../domain/orchestrator.js';
import { usageByKey, type ResourceClaim, type Usage } from '../../domain/resources.js';

/**
 * The resource gate on the Postgres limiter: claims become one all-or-nothing
 * booking, usage becomes a settle.
 */
@Injectable()
export class RateLimiterGate implements ResourceGate {
  constructor(
    private readonly limiter: RateLimiter,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async acquire(request: ResourceRequest): Promise<ResourceVerdict> {
    return this.verdictOf(await this.limiter.take(takeFor(request)));
  }

  async acquireUnlessQueued(request: ResourceRequest, keys: readonly string[]): Promise<ResourceVerdict | { outcome: 'queued'; resourceKey: string }> {
    const verdict = await this.limiter.takeUnlessQueued(takeFor(request), keys);
    return verdict.outcome === TakeOutcome.Queued ? { outcome: 'queued', resourceKey: verdict.resourceKey } : this.verdictOf(verdict);
  }

  async acquireTogether(requests: readonly ResourceRequest[], keys: readonly string[]): Promise<{ notBefore: Date; reservationIds: string[] } | null> {
    const inputs = requests.map(takeFor);
    const together = await this.limiter.takeTogether(inputs, keys);
    if (!together) return null;
    return { notBefore: new Date(this.clock.now().getTime() + together.waitMs), reservationIds: inputs.map((input) => input.reservationId.value) };
  }

  async acquireMany(requests: readonly ResourceRequest[], stopKey: string): Promise<ResourceVerdict[]> {
    const verdicts = await this.limiter.takeMany(requests.map(takeFor), stopKey);
    return verdicts.map((verdict) => this.verdictOf(verdict));
  }

  private verdictOf(verdict: TakeVerdict): ResourceVerdict {
    switch (verdict.outcome) {
      case TakeOutcome.Granted:
        // By this clock: how long it is from now is the database's to say, its
        // clock being the one every booking on the key was made against.
        return { outcome: 'granted', reservationId: verdict.reservationId.value, notBefore: new Date(this.clock.now().getTime() + verdict.waitMs) };
      case TakeOutcome.Throttled:
        return {
          outcome: 'parked',
          readyAt: new Date(this.clock.now().getTime() + verdict.retryAfterMs),
          resourceKey: verdict.resourceKey,
        };
      case TakeOutcome.Impossible:
        return {
          outcome: 'impossible',
          resourceKey: verdict.resourceKey,
          message: `${verdict.resourceKey} needs ${verdict.cost}, more than its capacity of ${verdict.capacity}.`,
        };
    }
  }

  async paceAt(reservationId: string): Promise<Date> {
    const [at] = await this.paceAtMany([reservationId]);
    return at!;
  }

  async paceAtMany(reservationIds: readonly string[]): Promise<Date[]> {
    const waits = await this.limiter.pace(reservationIds.map((id) => ReservationId.from(id)));
    const now = this.clock.now().getTime();
    return waits.map((wait) => new Date(now + wait));
  }

  async settle(reservationId: string, claims: readonly ResourceClaim[], usage: Usage | null): Promise<readonly string[] | void> {
    // A settle that failed says nothing, and every key is then treated as having capacity back.
    return (await this.limiter.settle(ReservationId.from(reservationId), usageByKey(claims, usage))) ?? undefined;
  }

  async refund(reservationId: string): Promise<void> {
    await this.limiter.refund(ReservationId.from(reservationId));
  }

  async listLapsed(limit: number): Promise<LapsedReservation[]> {
    const lapsed = await this.limiter.listLapsed(limit);
    Metrics.RateLimitReservationsOpen.set({}, await this.limiter.openReservations());
    return lapsed.map(({ reservationId, keys }) => ({ reservationId: reservationId.value, keys }));
  }

  async renew(reservationId: string): Promise<void> {
    await this.limiter.renew(ReservationId.from(reservationId));
  }

  async lapse(reservationId: string): Promise<void> {
    await this.limiter.lapse(ReservationId.from(reservationId));
  }

  async prune(settledBefore: Date, limit: number): Promise<number> {
    return this.limiter.pruneSettled(settledBefore, limit);
  }

  async openReservation(frame: Frame): Promise<LapsedReservation | null> {
    const reservationId = reservationFor(frame);
    const keys = await this.limiter.openKeys(reservationId);
    return keys ? { reservationId: reservationId.value, keys } : null;
  }
}

function takeFor({ run, frame, claims }: ResourceRequest) {
  return {
    tenantId: TenantId.from(run.tenantId),
    reservationId: reservationFor(frame),
    surface: isModelCall(frame.kind) ? LimitSurface.Llm : LimitSurface.Tool,
    costs: claims.map((claim) => ({ resourceKey: claim.key, cost: claim.estimate })),
  };
}

/**
 * One reservation per frame attempt. A step resumed from `resource_wait`
 * keeps its attempt and so its id, and a replay after a crash finds the
 * reservation it already took rather than taking twice.
 */
export function reservationFor(frame: Pick<Frame, 'id' | 'attempt'>): ReservationId {
  return ReservationId.from(`${ReservationId.prefix}_${frame.id}_${frame.attempt}`);
}

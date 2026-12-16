import { Inject, Injectable, Logger } from '@nestjs/common';
import { instrumented, outcomeRecorder } from '@junction/observability';
import { CLOCK, POD_ID, type Clock } from '../../kernel/index.js';
import { ownerKind } from '../../limits/domain/resource-key.js';
import { Metrics } from '../../observability/metrics.js';
import { FairQueue, costOn, type DrainOrder, type QueueTags, type Waiter } from '../domain/fair-queue.js';
import { InterruptService } from './interrupt.service.js';
import {
  CONTINUATION_SCHEDULER,
  HARNESS_STORE,
  RESOURCE_GATE,
  RESOURCE_QUEUE_STORE,
  type ContinuationScheduler,
  type HarnessStore,
  type ResourceGate,
  type ResourceQueueStore,
  type ResourceVerdict,
} from './ports.js';
import { drainTime, scheduleDrain, timed } from './resource-admission.js';

const DRAIN_LEASE_MS = 30_000;
/** Bounds one pass, so a deep queue is drained in slices and the tags are written back between them. */
const GRANTS_PER_PASS = 1_000;
/**
 * Takes per round trip. The batch holds its keys' locks while it runs; a
 * step's first take does not wait for them, it queues, so what this bounds
 * is mostly the settles and refunds waiting behind a batch.
 */
const TAKE_BATCH = 200;
/**
 * What a pass loads. Per tenant, as many as a pass can grant, so no tenant
 * runs out of loaded waiters while it is still owed one. The cap is cut a
 * rank at a time, every tenant's first before anyone's second, so when it
 * bites each tenant still has total / tenants loaded, more than its share of
 * a pass. Past 2 000 tenants on one key the ones furthest ahead wait a pass.
 */
const WAITERS = { perTenant: GRANTS_PER_PASS, total: 2_000 } as const;
const MAX_PASSES = 5;

export const DRAIN_ORDER = Symbol('DrainOrder');

export interface DrainResult {
  granted: number;
  moved: number;
  /** Set when the key itself ran short; the next drain is booked for then. */
  nextDrainAt: Date | null;
  /** Another drain held the key. */
  busy: boolean;
}

interface PassResult {
  granted: number;
  moved: number;
  nextDrainAt: Date | null;
  /** The key ran short, as opposed to the queue running out. */
  short: boolean;
  /** Another drain has the key: this pass stopped and writes nothing back. */
  lost: boolean;
}

/**
 * A pass's hold on the key, renewed once half of it has gone. A pass is
 * normally well inside one lease; a slow database is what stretches it, and
 * then letting it lapse would hand the key to a second drain mid-pass.
 */
class DrainLease {
  constructor(
    private readonly queue: ResourceQueueStore,
    private readonly clock: Clock,
    private readonly resourceKey: string,
    private readonly leasedBy: string,
    private until: number,
  ) {}

  /** False when the key has gone to someone else. */
  async keep(): Promise<boolean> {
    const now = this.clock.now().getTime();
    if (now < this.until - DRAIN_LEASE_MS / 2) return true;
    const until = now + DRAIN_LEASE_MS;
    if (!(await this.queue.renew(this.resourceKey, this.leasedBy, new Date(until)))) return false;
    this.until = until;
    return true;
  }
}

/**
 * Hands a key's capacity to the steps parked on it in fair order, a batch of
 * takes per round trip.
 *
 * Grant then wake: the drain takes the reservation on the waiter's behalf,
 * with the waiter's own reservation id, then resolves its interrupt, and the
 * run wakes to find the gate replaying a grant. A run is never woken to race
 * for capacity it might not get.
 *
 * Three ways a try ends. Granted, and the tenant's tag moves on. Refused by
 * this key, and the drain stops: skipping to a smaller request would starve
 * large ones, so it books the next drain at the key's `retryAfter`. Refused
 * by another of the step's keys, a tenant's own quota say, and the waiter
 * moves to that key's queue so it does not hold this one up.
 */
@Injectable()
export class ResourceDrain {
  private readonly logger = new Logger(ResourceDrain.name);

  constructor(
    @Inject(HARNESS_STORE) private readonly store: HarnessStore,
    @Inject(RESOURCE_QUEUE_STORE) private readonly queue: ResourceQueueStore,
    @Inject(RESOURCE_GATE) private readonly gate: ResourceGate,
    private readonly interrupts: InterruptService,
    @Inject(CONTINUATION_SCHEDULER) private readonly scheduler: ContinuationScheduler,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(POD_ID) private readonly podId: string,
    @Inject(DRAIN_ORDER) private readonly order: DrainOrder,
  ) {}

  async drain(resourceKey: string): Promise<DrainResult> {
    const owner = ownerKind(resourceKey);
    return instrumented(
      'resource.drain',
      // The key on the span, where an open set costs nothing.
      { 'resource.key': resourceKey, 'resource.owner': owner },
      outcomeRecorder(Metrics.ResourceDrainDuration, { owner }),
      async (span) => {
        const result = await this.drainOnce(resourceKey);
        span.set({
          'resource.granted': result.granted,
          'resource.moved': result.moved,
          'resource.busy': result.busy,
          'resource.short': result.nextDrainAt !== null,
        });
        return result;
      },
    );
  }

  private async drainOnce(resourceKey: string): Promise<DrainResult> {
    // The lease is held by this call, not just this pod: two drains of one key
    // on the same pod (a settle's and the sweeper's, say) must not both
    // pass over it, or each grants the other's waiters again. The second
    // finds it held, asks for another pass, and returns.
    const leasedBy = `${this.podId}:${crypto.randomUUID().slice(0, 8)}`;
    const result: DrainResult = { granted: 0, moved: 0, nextDrainAt: null, busy: false };
    for (let pass = 0; pass < MAX_PASSES; pass += 1) {
      const now = this.clock.now();
      const tags = await timed('drain.lease', () => this.queue.acquireDrainLease(resourceKey, leasedBy, now, new Date(now.getTime() + DRAIN_LEASE_MS)));
      if (!tags) return { ...result, busy: pass === 0 };
      const lease = new DrainLease(this.queue, this.clock, resourceKey, leasedBy, now.getTime() + DRAIN_LEASE_MS);

      let outcome: PassResult;
      try {
        outcome = await this.pass(resourceKey, tags, lease);
      } catch (error) {
        // Let go with the tags as they stood; the sweeper retries the key.
        await this.queue.release(resourceKey, leasedBy, tags, this.clock.now());
        throw error;
      }
      if (outcome.lost) {
        // Nothing to write back: the tags are the new holder's now.
        this.logger.warn(`lost the drain lease on ${resourceKey} mid-pass`);
        result.granted += outcome.granted;
        result.moved += outcome.moved;
        return result;
      }
      const { drainRequested } = await timed('drain.release', () => this.queue.release(resourceKey, leasedBy, tags, outcome.nextDrainAt));
      result.granted += outcome.granted;
      result.moved += outcome.moved;
      result.nextDrainAt = outcome.nextDrainAt;
      if (outcome.nextDrainAt) await scheduleDrain(this.scheduler, resourceKey, outcome.nextDrainAt, this.clock.now());
      // A newcomer arrived while this pass held the key. Not worth another
      // pass when the key is short: the booked drain will see it.
      if (!drainRequested || outcome.short) break;
    }
    return result;
  }

  private async pass(resourceKey: string, tags: QueueTags, lease: DrainLease): Promise<PassResult> {
    const fair = new FairQueue(tags, this.order);
    let waiters = await timed('drain.waiters', () => this.queue.waiters(resourceKey, WAITERS));
    const partial = loadedPartially(waiters);
    const skip = new Set<string>();
    const startedRoots = new Set<string>();
    const resolutions = new DrainResolutions(this.interrupts, this.store, this.gate, this.queue, this.logger);
    let granted = 0;
    let moved = 0;
    let refused = 0;

    try {
      while (granted < GRANTS_PER_PASS) {
        // Checked before each batch's takes, the only writes a second
        // drain could repeat. Lost, the pass stops where it is: the
        // holder now has the key, and anything both granted is one
        // reservation id, taken once.
        if (!(await lease.keep())) return { granted, moved, nextDrainAt: null, short: false, lost: true };

        // Who goes next if every one of them is granted: the fair order
        // run ahead on a copy of the tags. The real tags move below, by
        // what the gate actually said.
        const trial = fair.trial();
        const batch: Waiter[] = [];
        while (batch.length < Math.min(TAKE_BATCH, GRANTS_PER_PASS - granted)) {
          const next = trial.pick(waiters, skip);
          if (!next) break;
          const { waiter, start } = next;
          waiters = waiters.filter((entry) => entry !== waiter);
          // Read with the window rather than looked up here. Cancelled while
          // parked: finalising the run closes the interrupt. A cancel landing
          // after the window was read is caught when the resolve finds the
          // interrupt closed, and what was taken for it goes back.
          const { frame } = waiter;
          if (!frame || waiter.cancelRequested || frame.status !== 'resource_wait') continue;
          trial.grant(waiter.tenantId, start, costOn(waiter, resourceKey));
          batch.push(waiter);
        }
        if (batch.length === 0) {
          // The window ran out with more parked behind it. Only when this pass
          // got somewhere: a window of cancelled runs not yet finalised would
          // otherwise drain in a loop; the sweeper picks that up.
          const more = partial && granted + moved + refused > 0;
          return { granted, moved, nextDrainAt: more ? this.clock.now() : null, short: false, lost: false };
        }

        const verdicts = await timed('drain.take', () => this.acquire(batch, resourceKey));
        // Only a root's first grant is news; the window says which have had one.
        const started = verdicts.flatMap((verdict, index) => {
          const waiter = batch[index]!;
          if (verdict.outcome !== 'granted' || waiter.rootFirstGrantedAt || startedRoots.has(waiter.rootRunId)) return [];
          startedRoots.add(waiter.rootRunId);
          return [waiter.rootRunId];
        });
        await this.queue.markGranted(started, this.clock.now());
        for (const [index, verdict] of verdicts.entries()) {
          const waiter = batch[index]!;
          if (verdict.outcome !== 'parked') {
            const waited = (this.clock.now().getTime() - waiter.parkedAt.getTime()) / 1_000;
            Metrics.ResourceWaitDuration.observe({ owner: ownerKind(resourceKey), outcome: verdict.outcome }, waited);
          }
          if (verdict.outcome === 'granted') {
            fair.grant(waiter.tenantId, fair.startOf(waiter.tenantId), costOn(waiter, resourceKey));
            resolutions.add(
              waiter.interruptId,
              { reservationId: verdict.reservationId, grantedAt: this.clock.now().toISOString(), notBefore: verdict.notBefore.toISOString() },
              verdict.reservationId,
            );
            granted += 1;
            continue;
          }
          if (verdict.outcome === 'impossible') {
            // The step asks again on waking and fails with the gate's message.
            resolutions.add(waiter.interruptId, { impossible: verdict.message }, null);
            refused += 1;
            continue;
          }
          const readyAt = drainTime(verdict.readyAt, this.clock.now());
          // The gate stopped here; the rest of the batch was not tried.
          if (verdict.resourceKey === resourceKey) return { granted, moved, nextDrainAt: readyAt, short: true, lost: false };
          // Later waiters of this tenant in the same batch were tried
          // regardless; past this batch the tenant sits the pass out.
          await this.move(waiter, verdict.resourceKey, readyAt);
          skip.add(waiter.tenantId);
          moved += 1;
        }
      }
      return { granted, moved, nextDrainAt: this.clock.now(), short: false, lost: false };
    } finally {
      // Whatever ends the pass. If it is an error, a grant not resolved here
      // is replayed by the next drain under the same reservation id.
      await resolutions.flush();
    }
  }

  /** The batch's takes in order, one statement where the gate can; a prefix if the key ran short. */
  private async acquire(batch: readonly Waiter[], resourceKey: string): Promise<ResourceVerdict[]> {
    const requests = batch.map((waiter) => ({
      run: { id: waiter.runId, tenantId: waiter.tenantId },
      frame: { id: waiter.frameId, attempt: waiter.frame!.attempt, kind: waiter.frame!.kind },
      claims: waiter.claims,
    }));
    if (this.gate.acquireMany) return this.gate.acquireMany(requests, resourceKey);
    const verdicts: ResourceVerdict[] = [];
    for (const request of requests) {
      const verdict = await this.gate.acquire(request);
      verdicts.push(verdict);
      if (verdict.outcome === 'parked' && verdict.resourceKey === resourceKey) break;
    }
    return verdicts;
  }

  private async move(waiter: Waiter, resourceKey: string, readyAt: Date): Promise<void> {
    await this.queue.enqueue(resourceKey, readyAt, this.clock.now());
    // The index first, as a park writes it first: a crash between leaves the
    // waiter found on the new key and its payload still naming the old.
    await this.queue.moveWaiter(waiter.interruptId, resourceKey);
    await this.store.patchInterruptPayload(waiter.interruptId, { resourceKey });
    await scheduleDrain(this.scheduler, resourceKey, readyAt, this.clock.now());
    this.logger.debug(`moved a waiter of run ${waiter.runId} to ${resourceKey}`);
  }
}

/**
 * Resolutions sent together: resolving them, their events and their wakes are
 * a few statements per batch, not per waiter. Fewer than a take batch: each
 * resolution writes its run's row, and a statement holds every row it wrote
 * until it commits.
 */
const RESOLUTION_BATCH = 100;

type Resolution = { id: string; resolution: Record<string, unknown>; reservationId: string | null };

/**
 * The drain's resolutions, sent RESOLUTION_BATCH at a time while the drain
 * goes on taking, one send in flight, so a granted step waits at most a
 * batch's worth of takes and the takes do not wait on the resolves. A grant whose
 * interrupt was closed without it meanwhile (its run cancelled after the
 * window was read) gives its reservation straight back rather than leaving
 * it to lapse. One found already resolved is someone else's grant of the
 * same reservation, in use: that one is left alone.
 */
class DrainResolutions {
  private pending: Resolution[] = [];
  private sending: Promise<void> = Promise.resolve();
  private failed: { error: unknown } | null = null;

  constructor(
    private readonly interrupts: InterruptService,
    private readonly store: HarnessStore,
    private readonly gate: ResourceGate,
    private readonly queue: ResourceQueueStore,
    private readonly logger: Logger,
  ) {}

  add(id: string, resolution: Record<string, unknown>, reservationId: string | null): void {
    this.pending.push({ id, resolution, reservationId });
    if (this.pending.length >= RESOLUTION_BATCH) this.send();
  }

  /** Sends what is left and waits for every send; throws the first that failed. */
  async flush(): Promise<void> {
    this.send();
    await this.sending;
    if (this.failed) throw this.failed.error;
  }

  private send(): void {
    const batch = this.pending;
    this.pending = [];
    if (batch.length === 0) return;
    // Held until `flush` rather than left unhandled. A grant a failed send
    // did not resolve is replayed by the next drain under the same id.
    this.sending = this.sending
      .then(() => this.resolve(batch))
      .catch((error: unknown) => {
        this.failed ??= { error };
      });
  }

  private async resolve(batch: readonly Resolution[]): Promise<void> {
    const resolved = new Set(await timed('drain.resolve', () => this.interrupts.resolveResources(batch)));
    // Resolved here or closed before: none of them waits any longer.
    await this.queue.removeWaiters(batch.map((entry) => entry.id));
    for (const { id, reservationId } of batch) {
      if (resolved.has(id) || !reservationId) continue;
      const closed = await this.store.getInterrupt(id);
      if (closed?.status === 'resolved') continue;
      await this.gate.refund(reservationId).catch((error: unknown) => this.logger.warn(`could not give back ${reservationId}: ${String(error)}`));
    }
  }
}

/** Whether the window may have left waiters out. A tenant with exactly `perTenant` costs a spare drain. */
function loadedPartially(waiters: readonly Waiter[]): boolean {
  if (waiters.length >= WAITERS.total) return true;
  const perTenant = new Map<string, number>();
  for (const { tenantId } of waiters) {
    const count = (perTenant.get(tenantId) ?? 0) + 1;
    if (count >= WAITERS.perTenant) return true;
    perTenant.set(tenantId, count);
  }
  return false;
}

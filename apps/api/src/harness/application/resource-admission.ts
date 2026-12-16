import { Inject, Injectable } from '@nestjs/common';
import { CLOCK, InterruptId, type Clock } from '../../kernel/index.js';
import { ownerKind } from '../../limits/domain/resource-key.js';
import { Metrics } from '../../observability/metrics.js';
import { fenceOf, type Frame, type PlannedFrame } from '../domain/frame.js';
import { InterruptKeys, type Interrupt } from '../domain/interrupt.js';
import type { ResourceClaim, Usage } from '../domain/resources.js';
import type { Run } from '../domain/run.js';
import { InterruptService } from './interrupt.service.js';
import { ResourceLedger } from './resource-ledger.js';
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

export type Admission =
  | { outcome: 'granted'; reservationId: string }
  | { outcome: 'parked' }
  | { outcome: 'impossible'; message: string };

/** What a parked step's `resource` interrupt carries; the drain reads it back as a `Waiter`. */
export interface ResourcePayload extends Record<string, unknown> {
  resourceKey: string;
  frameKey: string;
  attempt: number;
  claims: ResourceClaim[];
}

/** One park per attempt, so the drain's resolution is found by key when the step comes back. */
export function resourceInterruptKey(frame: PlannedFrame): string {
  return InterruptKeys.resource(`${frame.key}#${frame.attempt}`);
}

/**
 * How long a step booked a little ahead waits where it is, holding its run,
 * rather than letting go and being woken at its time. A wake costs an
 * advance; a wait this short costs less than one.
 */
export const IN_PROCESS_WAIT_MS = Symbol('InProcessWaitMs');
export const DEFAULT_IN_PROCESS_WAIT_MS = 250;
/** How many granted roots a pod remembers; the oldest is forgotten first, and asking again only costs the no-op write. */
const GRANTED_ROOTS_KEPT = 50_000;

/**
 * The gate as a step meets it: book a time, or join the queue.
 *
 * Booked, the step runs at its time: at once, after a short wait here, or,
 * further off, from `resource_wait` with its frame's `nextAttemptAt` at that
 * time, so the run is woken then. No interrupt, no drain.
 *
 * Not booked because its time is past a key's horizon, it parks on the key's
 * queue and the drain books it in fair order. A step whose keys already have
 * someone parked on them parks too, without asking: otherwise it would take
 * a time the drain was about to give a step that has been waiting, and the
 * fair order would only hold for steps unlucky enough to have been turned
 * away once. That includes a retried attempt: a retry is a new attempt, so it
 * queues like anything else.
 *
 * A step coming back, from the queue or from waiting for its time, asks again
 * under the same reservation id: a replay, which says when its time is.
 */
@Injectable()
export class ResourceAdmission {
  /**
   * Roots this pod has stamped as granted. A first grant is set once and
   * never cleared, so asking again is a no-op write; a child's step, whose
   * run never carries its root's stamp, would otherwise ask on every step.
   */
  private readonly grantedRoots = new Set<string>();

  constructor(
    @Inject(HARNESS_STORE) private readonly store: HarnessStore,
    @Inject(RESOURCE_QUEUE_STORE) private readonly queue: ResourceQueueStore,
    @Inject(RESOURCE_GATE) private readonly gate: ResourceGate,
    private readonly interrupts: InterruptService,
    @Inject(CONTINUATION_SCHEDULER) private readonly scheduler: ContinuationScheduler,
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly ledger: ResourceLedger,
    @Inject(IN_PROCESS_WAIT_MS) private readonly inProcessWaitMs: number,
  ) {}

  /**
   * `loaded`, the run's interrupts as the advance read them, spares the look
   * for this attempt's `resource` interrupt when there was none then: only
   * this step makes one, so there is none now either. One there then may
   * have been resolved since, so it is read again.
   *
   * `handsOut`: the step's work goes to a worker, which its keys' pace holds
   * at hand-out (`ToolHandOuts`), so the step only waits for its booking.
   */
  async admit(run: Run, frame: Frame, claims: ResourceClaim[], loaded?: readonly Interrupt[], handsOut = false): Promise<Admission> {
    const key = resourceInterruptKey(frame);
    const resolved = loaded && !loaded.some((interrupt) => interrupt.key === key) ? null : await this.store.findInterrupt(run.id, key);
    // A step back from the queue was granted by the drain, under its own reservation id: it only asks.
    const first = resolved ? null : await this.asked(run, frame, claims);
    if (first?.outcome === 'queued') {
      // Behind a waiter: its drain is already coming.
      await timed('park', () => this.park(run, frame, claims, first.resourceKey, null, 'queued'));
      return { outcome: 'parked' };
    }

    const verdict: ResourceVerdict = first ?? (await timed('admit.take', () => this.gate.acquire({ run, frame, claims })));
    switch (verdict.outcome) {
      case 'granted':
        // A booking with nobody queued starts the root as surely as one from the drain.
        if (!resolved) await this.started(run);
        if (!(await this.atItsTime(frame, claims, verdict.notBefore, verdict.reservationId, handsOut))) return { outcome: 'parked' };
        return { outcome: 'granted', reservationId: verdict.reservationId };
      case 'impossible':
        return { outcome: 'impossible', message: verdict.message };
      case 'parked':
        await timed('park', () => this.park(run, frame, claims, verdict.resourceKey, drainTime(verdict.readyAt, this.clock.now()), 'throttled'));
        return { outcome: 'parked' };
    }
  }

  /**
   * Admission for steps one advance runs together: each that is ready
   * joins, and once all `expected` have joined or gone their own way (a
   * frame already taken up, nothing to claim), their first asks are booked
   * in one round trip where the gate can. A step coming back from the queue,
   * or a batch that cannot go together, asks as `admit` would.
   */
  together(run: Run, expected: number, loaded?: readonly Interrupt[]): AdmissionTogether {
    return new AdmissionTogether(expected, (joined) => this.admitTogether(run, joined, loaded));
  }

  private async admitTogether(run: Run, joined: readonly Joined[], loaded?: readonly Interrupt[]): Promise<Admission[]> {
    // Back from the queue, or the advance cannot say it is not: those go alone.
    const fresh = (entry: Joined) => loaded !== undefined && !loaded.some((interrupt) => interrupt.key === resourceInterruptKey(entry.frame));
    const firsts = joined.filter(fresh);
    const together =
      firsts.length > 1 && this.gate.acquireTogether
        ? await timed('admit.take', () =>
            this.gate.acquireTogether!(
              firsts.map(({ frame, claims }) => ({ run, frame, claims })),
              keysOf(firsts.flatMap((entry) => entry.claims)),
            ),
          )
        : null;
    if (!together) return Promise.all(joined.map(({ frame, claims, handsOut }) => this.admit(run, frame, claims, loaded, handsOut)));

    await this.started(run);
    const booked = new Map(firsts.map((entry, index) => [entry, together.reservationIds[index]!]));
    return Promise.all(
      joined.map(async (entry): Promise<Admission> => {
        const reservationId = booked.get(entry);
        if (!reservationId) return this.admit(run, entry.frame, entry.claims, loaded, entry.handsOut);
        if (!(await this.atItsTime(entry.frame, entry.claims, together.notBefore, reservationId, entry.handsOut))) return { outcome: 'parked' };
        return { outcome: 'granted', reservationId };
      }),
    );
  }

  /** The root's first grant, stamped once; a root the advance already read as started is left as it is. */
  private async started(run: Run): Promise<void> {
    if ((run.id === run.rootRunId && run.firstGrantedAt) || this.grantedRoots.has(run.rootRunId)) return;
    await this.queue.markGranted([run.rootRunId], this.clock.now());
    if (this.grantedRoots.size >= GRANTED_ROOTS_KEPT) this.grantedRoots.delete(this.grantedRoots.values().next().value as string);
    this.grantedRoots.add(run.rootRunId);
  }

  /**
   * A step booked for `notBefore` runs then: now, after a short wait here,
   * or, further off, from `resource_wait` with the run woken at that time.
   * Its time come, the gate may hold it a little longer still, when steps
   * woken late have bunched up on its keys (`paceAt`), and it waits for
   * that the same way. False when it was put off: coming back, it asks
   * again, and the replay and the gate say its time has come. Work handed
   * to a worker is held at hand-out instead, where waking late cannot
   * bunch it up again.
   */
  private async atItsTime(frame: Frame, claims: readonly ResourceClaim[], notBefore: Date, reservationId: string, handsOut: boolean): Promise<boolean> {
    if (!(await this.waitUntil(frame, claims, notBefore, 'booked'))) return false;
    if (handsOut || !this.gate.paceAt) return true;
    return this.waitUntil(frame, claims, await timed('admit.dispatch', () => this.gate.paceAt!(reservationId)), 'spaced');
  }

  private async waitUntil(frame: Frame, claims: readonly ResourceClaim[], at: Date, reason: 'booked' | 'spaced'): Promise<boolean> {
    const waitMs = at.getTime() - this.clock.now().getTime();
    if (waitMs > this.inProcessWaitMs) {
      await this.store.finishFrame(frame.id, { status: 'resource_wait', nextAttemptAt: at }, fenceOf(frame));
      Metrics.ResourceWaits.inc({ owner: ownerKind(claims[0]?.key ?? ''), reason });
      return false;
    }
    if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
    return true;
  }

  /**
   * A first ask: queued behind whoever is waiting on one of the keys, or the
   * gate's verdict. One round trip where the gate can do both; otherwise the
   * queue is looked at first and, with nobody on it, null says ask the gate.
   */
  private async asked(run: Run, frame: Frame, claims: ResourceClaim[]): Promise<ResourceVerdict | { outcome: 'queued'; resourceKey: string } | null> {
    if (this.gate.acquireUnlessQueued) return timed('admit.take', () => this.gate.acquireUnlessQueued!({ run, frame, claims }, keysOf(claims)));
    const [queued] = await timed('admit.check', () => this.queue.keysWithWaiters(keysOf(claims)));
    return queued ? { outcome: 'queued', resourceKey: queued } : null;
  }

  async settle(reservationId: string, claims: readonly ResourceClaim[], usage: Usage | null): Promise<void> {
    await this.ledger.settle(reservationId, claims, usage);
  }

  async refund(reservationId: string, claims: readonly ResourceClaim[]): Promise<void> {
    await this.ledger.refund(reservationId, claims);
  }

  /** A frame reclaimed from a pod that has gone: what its attempt reserved goes back. */
  async abandon(frame: Frame): Promise<void> {
    await this.ledger.abandon(frame);
  }

  /** Interrupts closed outside the interrupt service: deadlines, a run finishing. */
  async closed(interrupts: readonly Interrupt[]): Promise<void> {
    await this.ledger.closed(interrupts);
  }

  /**
   * A cancelled run gives back what it was booked but never used: a frame
   * still in `resource_wait` with a reservation open, whether the drain
   * booked it or the step did and was waiting for its time.
   */
  async cancelled(run: Run, frames: readonly PlannedFrame[]): Promise<void> {
    for (const frame of frames) {
      if (frame.status !== 'resource_wait') continue;
      // Booked by the drain: its resolution names the reservation.
      const parked = await this.store.findInterrupt(run.id, resourceInterruptKey(frame));
      if (parked?.status === 'resolved' && typeof parked.resolution?.reservationId === 'string') {
        await this.refund(parked.resolution.reservationId, (parked.payload as ResourcePayload).claims);
        continue;
      }
      // Booked by the step itself, waiting for its time.
      const open = parked ? null : await this.gate.openReservation(frame as Frame);
      if (open) await this.gate.refund(open.reservationId);
    }
  }

  /**
   * Parks on `resourceKey`'s queue. The queue row and the waiter go first, so
   * a crash before the interrupt leaves an empty queue, or an entry the drain
   * finds has no interrupt, rather than a waiter no drain knows about.
   * `drainAt` null: the key already has waiters, so its row and a drain
   * coming, and the row is written only to ask a drain mid-pass to go round
   * again.
   */
  private async park(
    run: Run,
    frame: Frame,
    claims: ResourceClaim[],
    resourceKey: string,
    drainAt: Date | null,
    reason: 'throttled' | 'queued',
  ): Promise<void> {
    if (drainAt) await this.queue.enqueue(resourceKey, drainAt, this.clock.now());
    else await this.queue.nudge(resourceKey, this.clock.now());
    const interruptId = InterruptId.forRun(run.id).value;
    await this.queue.addWaiter({
      interruptId,
      resourceKey,
      runId: run.id,
      rootRunId: run.rootRunId,
      tenantId: run.tenantId,
      frameId: frame.id,
      claims,
      priority: run.priority,
      root: run.id === run.rootRunId ? { createdAt: run.createdAt, firstGrantedAt: run.firstGrantedAt } : null,
      parkedAt: this.clock.now(),
    });
    const payload: ResourcePayload = { resourceKey, frameKey: frame.key, attempt: frame.attempt, claims };
    await this.interrupts.open([
      {
        id: interruptId,
        runId: run.id,
        rootRunId: run.rootRunId,
        tenantId: run.tenantId,
        frameId: frame.id,
        kind: 'resource',
        key: resourceInterruptKey(frame),
        payload,
      },
    ]);
    await this.store.finishFrame(frame.id, { status: 'resource_wait' }, fenceOf(frame));
    Metrics.ResourceWaits.inc({ owner: ownerKind(resourceKey), reason });
    if (drainAt) await scheduleDrain(this.scheduler, resourceKey, drainAt, this.clock.now());
  }
}

/**
 * A key that never refills, a concurrency key, says it is ready in a day.
 * Its capacity comes back on release, which drains at once; booking the
 * next drain at most this far out bounds how long a lost one goes unseen.
 */
const MAX_DRAIN_GAP_MS = 60_000;

export function drainTime(readyAt: Date, now: Date): Date {
  return new Date(Math.min(readyAt.getTime(), now.getTime() + MAX_DRAIN_GAP_MS));
}

export async function scheduleDrain(scheduler: ContinuationScheduler, resourceKey: string, at: Date, now: Date): Promise<void> {
  const delayMs = Math.max(0, at.getTime() - now.getTime());
  await scheduler.drain(resourceKey, delayMs > 0 ? { delayMs, dedupeKey: `drain:${resourceKey}@${at.getTime()}` } : {});
}

/** Wall time, not the harness clock: a test's fake clock would record nothing. */
export async function timed<T>(phase: string, work: () => Promise<T>): Promise<T> {
  const started = performance.now();
  try {
    return await work();
  } finally {
    Metrics.ResourcePhaseDuration.observe({ phase }, (performance.now() - started) / 1_000);
  }
}

function keysOf(claims: readonly ResourceClaim[]): string[] {
  return [...new Set(claims.map((claim) => claim.key))];
}

interface Joined {
  frame: Frame;
  claims: ResourceClaim[];
  handsOut: boolean;
}

/**
 * One advance's steps admitted together. Every step either
 * `join`s with its claims, and waits for its admission, or `skip`s, once:
 * when all `expected` have, the joined are admitted together.
 */
export class AdmissionTogether {
  private readonly joined: (Joined & { settle: (admission: Promise<Admission>) => void })[] = [];
  private arrived = 0;

  constructor(
    private readonly expected: number,
    private readonly admit: (joined: readonly Joined[]) => Promise<Admission[]>,
  ) {}

  join(frame: Frame, claims: ResourceClaim[], handsOut = false): Promise<Admission> {
    return new Promise<Admission>((resolve, reject) => {
      this.joined.push({ frame, claims, handsOut, settle: (admission) => admission.then(resolve, reject) });
      this.arrive();
    });
  }

  skip(): void {
    this.arrive();
  }

  private arrive(): void {
    this.arrived += 1;
    if (this.arrived !== this.expected || this.joined.length === 0) return;
    const admitted = this.admit(this.joined);
    this.joined.forEach((entry, index) => entry.settle(admitted.then((all) => all[index]!)));
  }
}

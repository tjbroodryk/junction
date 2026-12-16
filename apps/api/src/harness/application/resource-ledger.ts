import { Inject, Injectable } from '@nestjs/common';
import type { Frame } from '../domain/frame.js';
import type { Interrupt, InterruptHold } from '../domain/interrupt.js';
import { mergeClaims, type ResourceClaim, type Usage } from '../domain/resources.js';
import {
  CONTINUATION_SCHEDULER,
  HARNESS_STORE,
  RESOURCE_GATE,
  RESOURCE_QUEUE_STORE,
  type ContinuationScheduler,
  type HarnessStore,
  type ResourceGate,
  type ResourceQueueStore,
} from './ports.js';

/** The reservation the interrupt holds now, with its share of the claims; null when it holds none. */
export function heldBy(interrupt: Interrupt): InterruptHold | null {
  if (interrupt.reservationId === null) return null;
  return { reservationId: interrupt.reservationId, heldClaims: interrupt.heldClaims, ...(interrupt.soleHolder ? { soleHolder: true as const } : {}) };
}

/**
 * Gives capacity back, and wakes whoever is queued for it.
 *
 * Kept apart from admission because the interrupt service needs it, and
 * admission needs the interrupt service: whichever path closes an interrupt
 * that holds a reservation — a result, a denial, a child finishing, a
 * deadline, a cancel — calls `closed`, and the last holder to close settles.
 */
@Injectable()
export class ResourceLedger {
  constructor(
    @Inject(HARNESS_STORE) private readonly store: HarnessStore,
    @Inject(RESOURCE_GATE) private readonly gate: ResourceGate,
    @Inject(RESOURCE_QUEUE_STORE) private readonly queue: ResourceQueueStore,
    @Inject(CONTINUATION_SCHEDULER) private readonly scheduler: ContinuationScheduler,
  ) {}

  async settle(reservationId: string, claims: readonly ResourceClaim[], usage: Usage | null): Promise<void> {
    const back = await this.gate.settle(reservationId, claims, usage);
    // Only keys that got capacity back can have a queue worth draining now: a
    // rate key settled at its estimate gave nothing back.
    if (back) await this.drainKeys(back);
    else await this.drainAfterReturn(claims);
  }

  async refund(reservationId: string, claims: readonly ResourceClaim[]): Promise<void> {
    await this.gate.refund(reservationId);
    await this.drainAfterReturn(claims);
  }

  /**
   * Settles each held reservation among `interrupts` whose holders are now
   * all closed. Each holder pays for its own call: what the result reported,
   * else its estimate; nothing for a call that never ran. Keys of calls that
   * opened no holder at all settle at zero. A second settle of one
   * reservation is a no-op in the limiter, so two holders closing at once
   * cost nothing extra.
   */
  async closed(interrupts: readonly Interrupt[]): Promise<void> {
    // A parked step closed without the drain (a cancel, a deadline): it leaves the queue's index.
    await this.queue.removeWaiters(interrupts.filter((interrupt) => interrupt.kind === 'resource' && interrupt.status !== 'open').map((interrupt) => interrupt.id));
    const reservations = new Map<string, string>();
    for (const interrupt of interrupts) {
      const held = heldBy(interrupt);
      if (!held || interrupt.status === 'open') continue;
      // Its own reservation, and closed: it is everything there is to settle.
      if (interrupt.kind === 'tool_call' && interrupt.soleHolder) await this.settleHeld(held.reservationId, [interrupt]);
      else reservations.set(held.reservationId, interrupt.runId);
    }
    for (const [reservationId, runId] of reservations) await this.settleIfDone(reservationId, runId);
  }

  /**
   * One attempt of a call finished and the call goes on, to be tried again:
   * its share of the reservation is done, though its interrupt stays open.
   */
  async attemptFinished(reservationId: string, runId: string): Promise<void> {
    await this.settleIfDone(reservationId, runId);
  }

  private async settleIfDone(reservationId: string, runId: string): Promise<void> {
    // Only the interrupts this reservation touches, not the whole run: this
    // runs once for every call that closes.
    const holding = await this.store.interruptsHolding(runId, reservationId);
    if (holding.some((interrupt) => interrupt.status === 'open' && heldBy(interrupt)?.reservationId === reservationId)) return;
    await this.settleHeld(reservationId, holding);
  }

  /** Settles `reservationId` from the interrupts that held it, all closed. */
  private async settleHeld(reservationId: string, holding: readonly Interrupt[]): Promise<void> {
    const current = holding.filter((interrupt) => heldBy(interrupt)?.reservationId === reservationId);
    const finished = holding.flatMap((interrupt) => interrupt.settledHolds.filter((hold) => hold.reservationId === reservationId));
    if (current.length === 0 && finished.length === 0) return;

    const used = new Map<string, number>();
    const add = (claim: ResourceClaim, amount: number) => used.set(claim.key, (used.get(claim.key) ?? 0) + amount);
    for (const holder of current) for (const claim of heldBy(holder)?.heldClaims ?? []) add(claim, usedBy(holder, claim));
    for (const hold of finished) for (const claim of hold.heldClaims) add(claim, hold.usage?.[claim.meter] ?? claim.estimate);

    // Settled by key: claims whose meter is the key, so two calls of one
    // tool add up rather than one's report standing for both.
    const all = [...current.flatMap((holder) => heldBy(holder)?.heldClaims ?? []), ...finished.flatMap((hold) => hold.heldClaims)];
    const claims = mergeClaims(all).map((claim) => ({ ...claim, meter: claim.key }));
    await this.settle(reservationId, claims, Object.fromEntries(used));
  }

  /** Forgets reservations settled before `before`, where the gate keeps any. */
  async pruneSettled(before: Date, limit: number): Promise<number> {
    return (await this.gate.prune?.(before, limit)) ?? 0;
  }

  /**
   * Reservations whose lease ran out. One still held, by a tool call the
   * caller has not resolved or a workflow still running, gets another lease:
   * a tool may legitimately take hours. Anything else belonged to a pod
   * that died between taking and settling, and goes back, so its keys drain.
   * A settle that arrives after all is still charged, with decay.
   */
  async sweepLapsed(limit: number): Promise<{ renewed: number; lapsed: number }> {
    const lapsed = await this.gate.listLapsed(limit);
    if (lapsed.length === 0) return { renewed: 0, lapsed: 0 };
    const held = await this.store.heldReservations(lapsed.map((entry) => entry.reservationId));
    const freed = new Set<string>();
    for (const { reservationId, keys } of lapsed) {
      if (held.has(reservationId)) {
        await this.gate.renew(reservationId);
        continue;
      }
      await this.gate.lapse(reservationId);
      for (const key of keys) freed.add(key);
    }
    await this.drainKeys([...freed]);
    return { renewed: held.size, lapsed: lapsed.length - held.size };
  }

  /**
   * A frame whose pod has gone gives back what its attempt took, now
   * rather than when the lease lapses: the next attempt asks for the same
   * capacity, and would otherwise queue behind the attempt it replaces. As
   * in `sweepLapsed`, a reservation an open interrupt still holds (tool
   * calls a dispatch handed out before its pod died) stays.
   */
  async abandon(frame: Frame): Promise<void> {
    const open = await this.gate.openReservation(frame);
    if (!open) return;
    if ((await this.store.heldReservations([open.reservationId])).has(open.reservationId)) return;
    await this.gate.lapse(open.reservationId);
    await this.drainKeys(open.keys);
  }

  private async drainAfterReturn(claims: readonly ResourceClaim[]): Promise<void> {
    await this.drainKeys(claims.map((claim) => claim.key));
  }

  private async drainKeys(keys: readonly string[]): Promise<void> {
    if (keys.length === 0) return;
    for (const key of await this.queue.keysWithWaiters([...new Set(keys)])) await this.scheduler.drain(key);
  }
}

/** One holder's use of one claim. An approval never uses anything: the child after it does. */
function usedBy(holder: Interrupt, claim: ResourceClaim): number {
  if (holder.status !== 'resolved' || holder.kind === 'approval') return 0;
  if (holder.kind === 'tool_call') {
    if (holder.resolution?.outcome === 'denied') return 0;
    const usage = holder.resolution?.usage as Usage | undefined;
    return usage?.[claim.meter] ?? claim.estimate;
  }
  return claim.estimate;
}

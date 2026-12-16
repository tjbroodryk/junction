import { Inject, Injectable, Logger } from '@nestjs/common';
import { UNIT_OF_WORK, type UnitOfWork } from '../../database/unit-of-work.js';
import { CLOCK, type Clock } from '../../kernel/index.js';
import { GO_WITHIN_MS } from '../../limits/domain/gcra.js';
import { Metrics } from '../../observability/metrics.js';
import type { Interrupt, OfferedCall } from '../domain/interrupt.js';
import { RESOURCE_GATE, RUN_PAUSE_STORE, type PauseCheck, type ResourceGate, type RunPauseStore } from './ports.js';

/** A call on a queue, as the store keeps it. */
export interface HandOutEntry {
  interruptId: string;
  tenantId: string;
  queue: string;
  toolName: string;
}

/** A call handed to a worker: the interrupt, which hand-out this is, and until when it is that worker's. */
export interface HandedOut {
  interrupt: Interrupt;
  queue: string;
  handout: number;
  leaseUntil: Date;
}

/**
 * Where queued tool calls are in being handed out. The `tool_call`
 * interrupt is the truth about the call; this is only who has it. A call
 * whose interrupt is closed, or awaiting approval or a retry, is never handed
 * out, whatever its row says.
 */
export interface ToolHandOutStore {
  /** Ready to hand out, now: new, or back after a retry or approval. */
  offer(entries: readonly HandOutEntry[]): Promise<void>;
  /**
   * Up to `max` ready calls on any of the queues, handed out until
   * `leaseUntil`: by their run's priority, oldest first among equals, or
   * with `listed` the queues' order first. None of a paused run's.
   */
  lease(request: { tenantId: string | null; queues: readonly string[]; tools: readonly string[] | null; max: number; leaseUntil: Date; now: Date; order: LeaseOrder; pauses: PauseCheck }): Promise<HandedOut[]>;
  /**
   * These calls, all one tenant's, if still ready and their run not paused,
   * handed out until `leaseUntil`: what a push adapter is about to send.
   */
  handOut(interruptIds: readonly string[], leaseUntil: Date, pauses: PauseCheck): Promise<HandedOut[]>;
  /** Another lease for a call still leased. False when it has gone: resolved, cancelled, or handed out again. */
  renew(tenantId: string, interruptId: string, leaseUntil: Date, now: Date): Promise<boolean>;
  /** Resolved: forgotten. */
  resolved(interruptIds: readonly string[]): Promise<void>;
  /**
   * Ready and not handed out yet: taken off the queue, to wait behind an
   * approval after all. The ids it took back; one a worker already has is not.
   */
  withdraw(interruptIds: readonly string[]): Promise<string[]>;
  /** Handed out to someone who never got them: ready again at once, at the head of the queue. */
  requeue(interruptIds: readonly string[]): Promise<void>;
  /**
   * Leased before their time: ready again, but not handed out before
   * `readyAt`. Leases pass them over until then rather than taking them
   * again and again, and take them in that order after.
   */
  defer(entries: readonly { interruptId: string; readyAt: Date }[]): Promise<void>;
  /**
   * Calls whose lease ran out unresolved, made ready again, up to `limit`;
   * rows whose interrupt has closed are dropped on the way.
   */
  takeLapsed(now: Date, limit: number): Promise<HandOutEntry[]>;
}

export const TOOL_HAND_OUT_STORE = Symbol('ToolHandOutStore');

/** `LeaseToolCallsBody.order`. */
export type LeaseOrder = 'priority' | 'listed';

/**
 * How queued calls reach workers (`JUNCTION_TOOL_TRANSPORT`). The deployment
 * picks one.
 *
 * `pull`: calls wait in the store, and `ready` wakes workers waiting in
 * `POST /v1/tool-calls/lease` on any pod. `push`: junction hands the calls
 * out itself, on a lease, and `send` gets them to a worker (a broker, an
 * async invoke); one never received is requeued when its lease runs out.
 */
export type ToolSender =
  | { readonly kind: 'pull'; ready(tenantId: string, queue: string): Promise<void> }
  | {
      readonly kind: 'push';
      readonly name: string;
      send(tenantId: string, queue: string, calls: readonly HandedOut[]): Promise<void>;
    };

export const TOOL_SENDER = Symbol('ToolSender');

export interface ToolHandOutOptions {
  /** How long a push adapter's worker has a call before it goes out again, unless renewed. */
  leaseMs: number;
}

export const TOOL_HAND_OUT_OPTIONS = Symbol('ToolHandOutOptions');

export const LEASE_LIMITS = {
  maxCalls: 100,
  defaultCalls: 10,
  defaultLeaseMs: 60_000,
  maxLeaseMs: 15 * 60_000,
  maxQueues: 20,
} as const;

export interface LeaseRequest {
  /** Null for every tenant's calls: a worker leasing without `Junction-Tenant`. */
  tenantId: string | null;
  queues: readonly string[];
  tools: readonly string[] | null;
  max: number;
  leaseMs: number;
  /** `priority` when absent. */
  order?: LeaseOrder;
}

/**
 * Tool calls on queues, for workers rather than the caller.
 *
 * A direct tool call goes on a queue when its tool or its run names one.
 * It is offered once it may run (opened without an approval in front, then
 * approved, or back from a retry), handed to a worker on a lease, and
 * forgotten when resolved. Resolutions come through the interrupt like any
 * other; the first wins, and a worker whose lease lapsed finds its late
 * one not applied.
 */
@Injectable()
export class ToolHandOuts {
  private readonly logger = new Logger(ToolHandOuts.name);

  constructor(
    @Inject(TOOL_HAND_OUT_STORE) private readonly store: ToolHandOutStore,
    @Inject(TOOL_SENDER) private readonly sender: ToolSender,
    @Inject(TOOL_HAND_OUT_OPTIONS) private readonly options: ToolHandOutOptions,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(RUN_PAUSE_STORE) private readonly pauses: RunPauseStore,
    @Inject(UNIT_OF_WORK) private readonly uow: UnitOfWork,
    @Inject(RESOURCE_GATE) private readonly gate: ResourceGate,
  ) {}

  /**
   * The lease a call opening on a queue is written with, already handed out,
   * when this install pushes calls: one write, and a call whose send never
   * happens lapses and goes out again. Undefined when workers pull.
   */
  handOutOnOpen(): number | undefined {
    return this.sender.kind === 'push' ? this.options.leaseMs : undefined;
  }

  /**
   * Puts the queued ones of these calls up for a worker. Calls with no queue,
   * or not yet runnable, are left alone. `stored`: those already written with
   * their interrupt, to be handed out, or sent when written handed out.
   */
  async offer(interrupts: readonly Interrupt[], stored: readonly OfferedCall[] = []): Promise<void> {
    const entries = interrupts.flatMap((interrupt): HandOutEntry[] => {
      const { queue, toolName, awaitingApproval, awaitingRetry } = interrupt.payload;
      if (
        interrupt.kind !== 'tool_call' ||
        interrupt.status !== 'open' ||
        typeof queue !== 'string'
      )
        return [];
      if (awaitingApproval === true || awaitingRetry === true) return [];
      return [
        {
          interruptId: interrupt.id,
          tenantId: interrupt.tenantId,
          queue,
          toolName: String(toolName),
        },
      ];
    });
    if (entries.length === 0) return;
    const storedById = new Map(stored.map((call) => [call.id, call]));
    const unstored = entries.filter((entry) => !storedById.has(entry.interruptId));
    if (unstored.length > 0) await this.store.offer(unstored);
    const leased = new Map<string, HandedOut>();
    for (const interrupt of interrupts) {
      const leaseUntil = storedById.get(interrupt.id)?.leaseUntil;
      if (leaseUntil) leased.set(interrupt.id, { interrupt, queue: String(interrupt.payload.queue), handout: 1, leaseUntil });
    }
    // Once the rows are there for a worker to find.
    const handOut = () =>
      this.handOut(entries.filter((entry) => !leased.has(entry.interruptId)), [...leased.values()]).catch((error: unknown) =>
        this.logger.warn(`Could not hand out tool calls: ${String(error)}`),
      );
    this.uow.afterCommit(handOut);
  }

  async lease(request: LeaseRequest): Promise<HandedOut[]> {
    return (await this.leaseDue(request)).calls;
  }

  /** Back off the queue, if no worker has them yet: the ids taken back. */
  async withdraw(interruptIds: readonly string[]): Promise<string[]> {
    return interruptIds.length === 0 ? [] : this.store.withdraw(interruptIds);
  }

  /**
   * Calls a worker may run now, and when the soonest of the rest may go.
   * Each leased call is paced on its keys in the lease's order, so the first
   * gets the earliest time; one whose time has not come goes back to ready
   * and is handed out by a lease at that time. A worker is only ever given
   * what it may start at once.
   */
  async leaseDue(request: LeaseRequest): Promise<{ calls: HandedOut[]; nextAt: Date | null }> {
    const now = this.clock.now();
    const leased = await this.store.lease({
      ...request,
      order: request.order ?? 'priority',
      leaseUntil: new Date(now.getTime() + request.leaseMs),
      now,
      pauses: await this.pauseCheck(request.tenantId),
    });
    const { go, later, nextAt } = await this.paced(leased);
    // Paced now, so not leased again before their time.
    if (later.length > 0)
      await this.store.defer(
        later.map(({ call, at }) => ({ interruptId: call.interrupt.id, readyAt: at })),
      );
    if (go.length > 0) Metrics.ToolCallsHandedOut.inc({ via: 'pull' }, go.length);
    return { calls: go, nextAt };
  }

  /**
   * Splits calls into those whose keys let them go now and those that must
   * wait, each with its time, and when the first of those may go. One ask
   * of the gate for all of them, placed in the order given.
   */
  private async paced(
    calls: readonly HandedOut[],
  ): Promise<{ go: HandedOut[]; later: { call: HandedOut; at: Date }[]; nextAt: Date | null }> {
    const held = calls.flatMap((call) => {
      const reservationId = call.interrupt.reservationId;
      return reservationId !== null ? [{ call, reservationId }] : [];
    });
    const times = new Map<HandedOut, Date>();
    if (held.length > 0) {
      const ids = held.map((entry) => entry.reservationId);
      const gate = this.gate;
      const at = gate.paceAtMany
        ? await gate.paceAtMany(ids)
        : gate.paceAt
          ? await ids.reduce<Promise<Date[]>>(
              async (done, id) => [...(await done), await gate.paceAt!(id)],
              Promise.resolve([]),
            )
          : [];
      held.forEach((entry, index) => {
        if (at[index]) times.set(entry.call, at[index]!);
      });
    }
    const go: HandedOut[] = [];
    const later: { call: HandedOut; at: Date }[] = [];
    let nextAt: Date | null = null;
    const now = this.clock.now().getTime();
    for (const call of calls) {
      const at = times.get(call);
      if (!at || at.getTime() - now <= GO_WITHIN_MS) {
        go.push(call);
        continue;
      }
      later.push({ call, at });
      if (!nextAt || at < nextAt) nextAt = at;
    }
    return { go, later, nextAt };
  }

  /** Null when the call is no longer the worker's. */
  async renew(tenantId: string, interruptId: string, leaseMs: number): Promise<Date | null> {
    const now = this.clock.now();
    const until = new Date(now.getTime() + leaseMs);
    return (await this.store.renew(tenantId, interruptId, until, now)) ? until : null;
  }

  async resolved(interruptIds: readonly string[]): Promise<void> {
    if (interruptIds.length > 0) await this.store.resolved(interruptIds);
  }

  /** Leased for a worker that went before it could be told: back for the next one, rather than leased until the lease lapses. */
  async requeue(handed: readonly HandedOut[]): Promise<void> {
    if (handed.length === 0) return;
    await this.store.requeue(handed.map((call) => call.interrupt.id));
    await this.handOut(
      handed.map((call) => ({
        interruptId: call.interrupt.id,
        tenantId: call.interrupt.tenantId,
        queue: call.queue,
        toolName: String(call.interrupt.payload.toolName),
      })),
    );
  }

  /** The sweep's part: calls whose worker went quiet are requeued and handed out again. */
  async requeueLapsed(limit: number): Promise<number> {
    const lapsed = await this.store.takeLapsed(this.clock.now(), limit);
    if (lapsed.length === 0) return 0;
    Metrics.ToolCallLeasesLapsed.inc({}, lapsed.length);
    await this.handOut(lapsed);
    return lapsed.length;
  }

  /**
   * Signals pull workers, or hands calls out and sends them. `handed`:
   * written already handed out as they opened, so only sent.
   */
  private async handOut(entries: readonly HandOutEntry[], handed: readonly HandedOut[] = []): Promise<void> {
    const sends = new Map<string, HandedOut[]>();
    for (const call of handed) {
      const key = `${call.interrupt.tenantId}\u0000${call.queue}`;
      sends.set(key, [...(sends.get(key) ?? []), call]);
    }
    for (const calls of sends.values()) await this.sendPaced(calls[0]!.interrupt.tenantId, calls[0]!.queue, calls);

    const byQueue = new Map<string, HandOutEntry[]>();
    for (const entry of entries) {
      const key = `${entry.tenantId}\u0000${entry.queue}`;
      byQueue.set(key, [...(byQueue.get(key) ?? []), entry]);
    }
    for (const group of byQueue.values()) {
      const { tenantId, queue } = group[0]!;
      if (this.sender.kind === 'pull') {
        await this.sender.ready(tenantId, queue);
        continue;
      }
      const leaseUntil = new Date(this.clock.now().getTime() + this.options.leaseMs);
      const handed = await this.store.handOut(
        group.map((entry) => entry.interruptId),
        leaseUntil,
        await this.pauseCheck(tenantId),
      );
      if (handed.length > 0) await this.sendPaced(tenantId, queue, handed);
    }
  }

  /**
   * Sends what may start now; the rest stay handed out, on their lease, and
   * are sent when their time comes. A message is a worker's go-ahead, so
   * nothing is sent early. Not sent is not lost: a pod that goes before its
   * timer leaves them to lapse, and the sweep hands them out again.
   */
  private async sendPaced(
    tenantId: string,
    queue: string,
    handed: readonly HandedOut[],
  ): Promise<void> {
    if (this.sender.kind !== 'push') return;
    const { go, later, nextAt } = await this.paced(handed);
    if (go.length > 0) {
      await this.sender.send(tenantId, queue, go);
      Metrics.ToolCallsHandedOut.inc({ via: this.sender.name }, go.length);
    }
    if (later.length === 0 || !nextAt) return;
    const timer = setTimeout(
      () =>
        void this.sendPaced(
          tenantId,
          queue,
          later.map(({ call }) => call),
        ).catch((error: unknown) =>
          this.logger.warn(`Could not hand out tool calls: ${String(error)}`),
        ),
      Math.max(0, nextAt.getTime() - this.clock.now().getTime()),
    );
    timer.unref?.();
  }

  /**
   * Read from Redis here when that is where pauses are, the tenant's or with
   * no tenant every one's; Postgres's queries read `run_pause` themselves.
   */
  private async pauseCheck(tenantId: string | null): Promise<PauseCheck> {
    if (this.pauses.inSql) return { in: 'sql' };
    return { in: 'given', pauses: tenantId === null ? await this.pauses.listAll() : await this.pauses.list(tenantId) };
  }
}

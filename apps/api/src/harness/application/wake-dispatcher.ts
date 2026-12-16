import { Inject, Injectable, Logger } from '@nestjs/common';
import type { WakeTarget } from '../domain/wake.js';

export interface ScheduledWake {
  id: string;
  target: WakeTarget;
  dueAt: Date;
  dedupeKey: string | null;
  attempts: number;
}

/**
 * The push scheduler's outbox: every wake is written here before it is sent,
 * so none is lost to a pod dying in between.
 */
export interface WakeStore {
  /** Writes a wake. Null when one with the same dedupe key is already there. */
  add(wake: { target: WakeTarget; dueAt: Date; dedupeKey: string | null }): Promise<ScheduledWake | null>;
  /** Takes one wake to send, for `leaseMs`. False when another has it. */
  acquireLease(id: string, leaseMs: number): Promise<boolean>;
  /** Takes up to `limit` due wakes no one is sending, oldest first, each for `leaseMs`. */
  takeDue(now: Date, limit: number, leaseMs: number): Promise<ScheduledWake[]>;
  /** Sent: gone. */
  sent(id: string): Promise<void>;
  /** Not sent: back, due at `dueAt`. */
  release(id: string, dueAt: Date): Promise<void>;
  /** The earliest wake not being sent, or null. */
  nextDue(): Promise<Date | null>;
  /** The earliest wake for one target. */
  nextFor(target: WakeTarget): Promise<ScheduledWake | null>;
  /** Resolves when a wake is added (on any process, where the store can tell), or after `ms`. */
  waitForChange(ms: number, signal?: AbortSignal): Promise<void>;
}

export const WAKE_STORE = Symbol('WakeStore');

/**
 * How a wake reaches a pod: a request to `/v1/internal/wake` with the
 * target in the body, by whatever the runtime has.
 */
export interface WakeSender {
  readonly name: string;
  /**
   * True: the wake is handed to something that delivers it later (a broker,
   * a queue, an async invoke) and `send` returns once it is accepted. False:
   * `send` is the delivery, and returns when the pod has done the work.
   */
  readonly queues: boolean;
  /** Takes a wake not yet due and holds it until then itself (Cloud Tasks, a Lambda durable timer). */
  readonly holdsDelays: boolean;
  send(wake: ScheduledWake): Promise<void>;
}

export const WAKE_SENDER = Symbol('WakeSender');

export interface WakeDispatchOptions {
  /** Sends in flight at once. For a sender that does the work (`queues: false`), the advances in flight. */
  concurrency: number;
}

export const WAKE_DISPATCH_OPTIONS = Symbol('WakeDispatchOptions');

/** Sends given up on; the sweeper finds the run again. */
const MAX_ATTEMPTS = 10;
/** The longest a dispatcher sleeps without looking, in case a nudge was missed. */
const IDLE_LOOK_MS = 30_000;

/**
 * Sends the wakes that have come due.
 *
 * Three things run it, and an install uses whichever it has: an always-on
 * dispatcher (`start`), which sleeps until the next wake is due and is woken
 * early when one is added; any request this pod is serving, on its way
 * out (`dispatchDueIfAny`); and the sweep. A wake is leased before it is
 * sent, so two of them never send it twice at once; one whose send fails
 * goes back with a backoff.
 */
@Injectable()
export class WakeDispatcher {
  private readonly logger = new Logger(WakeDispatcher.name);
  private readonly inFlight = new Set<Promise<void>>();
  private running: AbortController | null = null;
  private lastPassing = 0;

  constructor(
    @Inject(WAKE_STORE) private readonly store: WakeStore,
    // Null on an install that does not push: there is nothing to dispatch to.
    @Inject(WAKE_SENDER) private readonly sender: WakeSender | null,
    @Inject(WAKE_DISPATCH_OPTIONS) private readonly options: WakeDispatchOptions,
  ) {}

  /** Sends what is due, up to the room left; returns how many were taken. Without a sender, nothing. */
  async dispatchDue(limit = 200): Promise<number> {
    const sender = this.sender;
    if (!sender) return 0;
    const room = Math.min(limit, this.options.concurrency - this.inFlight.size);
    if (room <= 0) return 0;
    const due = await this.store.takeDue(new Date(), room, this.leaseMs(sender));
    for (const wake of due) {
      const sending = this.send(sender, wake);
      this.inFlight.add(sending);
      void sending.finally(() => this.inFlight.delete(sending));
    }
    // A sender that queues is quick: wait, so a caller (the sweep, a request on
    // its way out) knows they went. One that does the work is not waited for.
    if (sender.queues) await Promise.all([...this.inFlight]);
    return due.length;
  }

  /**
   * On the way out of a request: sends what has come due, if anything has,
   * at most once a second per process. So an install with traffic delivers
   * delayed wakes about as precisely as requests arrive, with no process of
   * its own. Only with a sender that queues; one that does the work would
   * hold the request for as long as the work takes.
   */
  async dispatchDueIfAny(): Promise<void> {
    if (!this.sender?.queues) return;
    const now = Date.now();
    if (now - this.lastPassing < 1_000) return;
    this.lastPassing = now;
    const next = await this.store.nextDue();
    if (next && next.getTime() <= now) await this.dispatchDue(50);
  }

  /** The always-on dispatcher: sends each wake as it comes due, until `stop`. */
  start(): void {
    if (this.running || !this.sender) return;
    const running = new AbortController();
    this.running = running;
    void (async () => {
      while (!running.signal.aborted) {
        try {
          await this.dispatchDue();
          const next = await this.store.nextDue();
          const wait = next ? Math.max(0, next.getTime() - Date.now()) : IDLE_LOOK_MS;
          // Full: wait for room rather than spinning.
          if (this.inFlight.size >= this.options.concurrency) await Promise.race([...this.inFlight]);
          else await this.store.waitForChange(Math.min(wait, IDLE_LOOK_MS), running.signal);
        } catch (error) {
          this.logger.warn(`dispatch failed: ${String(error)}`);
          await new Promise((resolve) => setTimeout(resolve, 1_000));
        }
      }
    })();
    this.logger.log(`dispatching wakes through ${this.sender.name}`);
  }

  async stop(): Promise<void> {
    this.running?.abort();
    this.running = null;
    await Promise.all([...this.inFlight]);
  }

  private async send(sender: WakeSender, wake: ScheduledWake): Promise<void> {
    try {
      await sender.send(wake);
      await this.store.sent(wake.id);
    } catch (error) {
      // `attempts` counts this one: `acquireLease` and `takeDue` add it.
      if (wake.attempts >= MAX_ATTEMPTS) {
        this.logger.error(`giving up on wake ${wake.id} (${describe(wake)}) after ${wake.attempts} attempts: ${String(error)}`);
        await this.store.sent(wake.id).catch(() => undefined);
        return;
      }
      this.logger.warn(`could not send wake ${wake.id} (${describe(wake)}), retrying: ${String(error)}`);
      await this.store.release(wake.id, new Date(Date.now() + Math.min(1_000 * 2 ** (wake.attempts - 1), 60_000))).catch(() => undefined);
    }
  }

  /** Long enough to cover the send: a queue accepts at once, a pod takes as long as an advance. */
  private leaseMs(sender: WakeSender): number {
    return sender.queues ? 60_000 : 16 * 60_000;
  }
}

export function describe(wake: Pick<ScheduledWake, 'target'>): string {
  return wake.target.kind === 'advance' ? `advance ${wake.target.runId}` : `drain ${wake.target.resourceKey}`;
}

import { Logger } from '@nestjs/common';
import type { Clock } from '../../../kernel/index.js';
import type { ContinuationScheduler, WakeOptions, WakePriority } from '../../application/ports.js';
import type { WakeTarget } from '../../domain/wake.js';

/** What the scheduler drives. Named rather than imported to avoid the cycle with `Harness`. */
export interface Advancer {
  advance(runId: string): Promise<unknown>;
}

export interface Drainer {
  drain(resourceKey: string): Promise<unknown>;
}

interface Delayed {
  target: WakeTarget;
  dueAt: number;
  dedupeKey: string | null;
  priority: WakePriority;
}

/** The lines, taken in this order. */
const PRIORITIES: readonly WakePriority[] = ['urgent', 'ongoing', 'new'];

/** A first-in, first-out line that doesn't copy itself on every take. */
class Line {
  private items: string[] = [];
  private head = 0;

  get size(): number {
    return this.items.length - this.head;
  }

  push(item: string): void {
    this.items.push(item);
  }

  shift(): string | null {
    if (this.head >= this.items.length) return null;
    const item = this.items[this.head]!;
    this.head += 1;
    // Let go of what has been taken once it is most of the array.
    if (this.head > 1_024 && this.head * 2 > this.items.length) {
      this.items = this.items.slice(this.head);
      this.head = 0;
    }
    return item;
  }
}

/**
 * Wakes in the same pod.
 *
 * Immediate wakes go on a ready queue; delayed ones sit in a list the `tick`
 * moves onto it against the clock. A real deployment pairs this with a
 * `setInterval`; a test calls `settle()`, which drains everything due at the
 * clock's current time and waits for the advances to finish — so a test that
 * moves a fake clock past a timer and settles has done exactly what a sweeper
 * would.
 *
 * At most `concurrency` advances run at once; the rest wait their turn here,
 * in memory, rather than all at once on the database pool. A burst (a
 * thousand resolutions landing together) would otherwise start a thousand
 * advances that each wait for a connection, and the drain, which needs one
 * per batch, waits behind them all. Drains are not counted: there is one per
 * key at most, and they go first.
 *
 * Nothing here survives the pod, which is the trade: this is for tests
 * and for a single pod where losing a wake on restart is acceptable because
 * the sweeper repairs it.
 */
export class LocalScheduler implements ContinuationScheduler {
  private readonly logger = new Logger(LocalScheduler.name);
  /**
   * Runs waiting for a slot, each line in arrival order, taken in
   * `PRIORITIES` order. `queuedRuns` says which line a run is waiting in, so
   * a second wake joins the first; a wake of a higher priority moves it up,
   * and the entry left behind is skipped when it comes round.
   */
  private lines: Record<WakePriority, Line> = { urgent: new Line(), ongoing: new Line(), new: new Line() };
  private readonly queuedRuns = new Map<string, WakePriority>();
  private readonly queuedDrains = new Set<string>();
  private delayed: Delayed[] = [];
  private readonly delayedKeys = new Set<string>();
  private readonly running = new Set<Promise<unknown>>();
  private advancing = 0;
  private tickBooked = false;
  private advancer: Advancer | null = null;
  private drainer: Drainer | null = null;
  private interval: ReturnType<typeof setInterval> | null = null;
  private closed = false;

  constructor(
    private readonly clock: Clock,
    private readonly concurrency = Number.POSITIVE_INFINITY,
  ) {}

  /** Wired after construction because the harness and the drain need the scheduler too. */
  attach(advancer: Advancer, drainer?: Drainer): void {
    this.advancer = advancer;
    this.drainer = drainer ?? null;
  }

  async wake(runId: string, options: WakeOptions = {}): Promise<void> {
    this.schedule({ kind: 'advance', runId }, options);
  }

  async drain(resourceKey: string, options: WakeOptions = {}): Promise<void> {
    this.schedule({ kind: 'drain', resourceKey }, options);
  }

  private schedule(target: WakeTarget, options: WakeOptions): void {
    const delay = options.delayMs ?? 0;
    if (delay <= 0) {
      this.makeReady(target, options.priority ?? 'ongoing');
      this.bookTick();
      return;
    }
    const dedupeKey = options.dedupeKey ?? null;
    if (dedupeKey) {
      if (this.delayedKeys.has(dedupeKey)) return;
      this.delayedKeys.add(dedupeKey);
    }
    this.delayed.push({ target, dueAt: this.clock.now().getTime() + delay, dedupeKey, priority: options.priority ?? 'ongoing' });
    // Running for real: a short delay (a wake window) fires on time rather
    // than at the next interval. A test drives `tick` with its own clock.
    if (this.interval) setTimeout(() => void this.tick(), delay).unref?.();
  }

  private makeReady(target: WakeTarget, priority: WakePriority): void {
    if (target.kind === 'drain') {
      this.queuedDrains.add(target.resourceKey);
      return;
    }
    const waiting = this.queuedRuns.get(target.runId);
    if (waiting && PRIORITIES.indexOf(waiting) <= PRIORITIES.indexOf(priority)) return;
    this.queuedRuns.set(target.runId, priority);
    this.lines[priority].push(target.runId);
  }

  /** The next run owed an advance: the lines in priority order, skipping entries a run left by moving up. */
  private nextRun(): string | null {
    for (const line of PRIORITIES) {
      for (let runId = this.lines[line].shift(); runId !== null; runId = this.lines[line].shift()) {
        if (this.queuedRuns.get(runId) !== line) continue;
        this.queuedRuns.delete(runId);
        return runId;
      }
    }
    return null;
  }

  private hasReady(): boolean {
    return PRIORITIES.some((line) => this.lines[line].size > 0);
  }

  /** One tick on the next macrotask, however many wakes arrive before it. */
  private bookTick(): void {
    if (this.tickBooked) return;
    this.tickBooked = true;
    setTimeout(() => {
      this.tickBooked = false;
      void this.tick();
    }, 0);
  }

  /** Runs every wake that is due, advances up to the cap. Safe to call from anywhere, any number of times. */
  async tick(): Promise<void> {
    if (this.closed) return;
    const now = this.clock.now().getTime();
    if (this.delayed.some((entry) => entry.dueAt <= now)) {
      const later: Delayed[] = [];
      for (const entry of this.delayed) {
        if (entry.dueAt > now) {
          later.push(entry);
          continue;
        }
        if (entry.dedupeKey) this.delayedKeys.delete(entry.dedupeKey);
        this.makeReady(entry.target, entry.priority);
      }
      this.delayed = later;
    }

    // One drain per key and one queued advance per run: duplicates collapse
    // here, and the leases plus `wake_requested` / `drain_requested` cover
    // the case where they could not.
    for (const key of this.queuedDrains) {
      const work = this.drainer?.drain(key);
      if (work) this.track(work, `drain ${key}`);
    }
    this.queuedDrains.clear();

    while (this.advancing < this.concurrency) {
      const runId = this.nextRun();
      if (runId === null) break;
      const work = this.advancer?.advance(runId);
      if (!work) continue;
      this.advancing += 1;
      this.track(
        work.finally(() => {
          this.advancing -= 1;
          // A slot came free: the next in line goes now, not at the next interval.
          if (this.hasReady()) this.bookTick();
        }),
        `advance ${runId}`,
      );
    }
  }

  private track(work: Promise<unknown>, what: string): void {
    const tracked = work.catch((error: unknown) => {
      this.logger.error(`${what} failed: ${String(error)}`);
    });
    this.running.add(tracked);
    void tracked.finally(() => this.running.delete(tracked));
  }

  /**
   * Drains until nothing is due and nothing is running.
   *
   * The test helper. Bounded, because a harness bug that wakes itself forever
   * should fail a test rather than hang it.
   */
  async settle(maxRounds = 200): Promise<void> {
    for (let round = 0; round < maxRounds; round += 1) {
      await this.tick();
      if (this.running.size === 0 && !this.hasDue()) return;
      await Promise.all([...this.running]);
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (this.running.size === 0 && !this.hasDue()) return;
    }
    throw new Error('LocalScheduler did not settle: a run keeps waking itself');
  }

  /** Earliest pending wake, so a test can move its clock straight to it. */
  nextDueAt(): Date | null {
    if (this.queuedRuns.size > 0 || this.queuedDrains.size > 0) return this.clock.now();
    if (this.delayed.length === 0) return null;
    return new Date(Math.min(...this.delayed.map((entry) => entry.dueAt)));
  }

  /** Test hook: forgets every wake not yet started, as a pod dying would. */
  dropPending(): void {
    this.lines = { urgent: new Line(), ongoing: new Line(), new: new Line() };
    this.queuedRuns.clear();
    this.queuedDrains.clear();
    this.delayed = [];
    this.delayedKeys.clear();
  }

  private hasDue(): boolean {
    if (this.queuedRuns.size > 0 || this.queuedDrains.size > 0) return true;
    const now = this.clock.now().getTime();
    return this.delayed.some((entry) => entry.dueAt <= now);
  }

  start(everyMs = 250): void {
    if (this.interval) return;
    this.interval = setInterval(() => void this.tick(), everyMs);
  }

  stop(): void {
    if (this.interval) clearInterval(this.interval);
    this.interval = null;
  }

  /**
   * Nothing more runs here, including what is pending: those wakes die with
   * the pod whatever happens, and the next pod's sweeper finds their runs.
   */
  async stopReceiving(): Promise<void> {
    this.closed = true;
    this.stop();
    await Promise.all([...this.running]);
  }
}

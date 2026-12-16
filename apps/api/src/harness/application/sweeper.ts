import { Inject, Injectable, Logger } from '@nestjs/common';
import { CLOCK, forEachConcurrently, type Clock } from '../../kernel/index.js';
import { Metrics } from '../../observability/metrics.js';
import { CollectionService } from './collections.js';
import { Harness } from './harness.js';
import { ResourceLedger } from './resource-ledger.js';
import { STREAM_LOG, STREAM_LOG_RETENTION_MS, type StreamLog } from './stream-log.js';
import { ToolHandOuts } from './tool-hand-outs.js';
import { USAGE_LEDGER, type UsageLedger } from './usage.js';
import {
  CONTINUATION_SCHEDULER,
  HARNESS_STORE,
  LLM_CACHE,
  RESOURCE_QUEUE_STORE,
  RUN_WATCHER_REGISTRY,
  WAKE_DEDUPE,
  type LlmCache,
  type RunWatcherRegistry,
  type ContinuationScheduler,
  type HarnessStore,
  type ResourceQueueStore,
  type WakeDedupe,
} from './ports.js';

/** A group whose caller has said nothing for this long is treated as closed. */
const GROUP_STALE_MS = 60 * 60_000;
const BATCH = 200;
/** For repairs that only send a wake or a drain, taken once per sweep. */
const SEND_BATCH = 1_000;
const PRUNE_BATCH = 1_000;
/** Repairs in flight at once: each is a few queries, and the pool is shared with live traffic. */
const CONCURRENCY = 8;
const MAX_PASSES = 20;
/** Just under the 30-second timer in `HarnessModule`. */
const SWEEP_LEASE_MS = 25_000;
/** Left of the lease when the budget runs out, for the stage in hand to finish. */
const SWEEP_MARGIN_MS = 5_000;
/** A settled reservation is read by nothing but a late settle, which comes within the work's own deadline. */
const RESERVATION_RETENTION_MS = 7 * 24 * 60 * 60_000;
/** A key nobody has waited on for this long starts its fair queue over. */
const QUEUE_IDLE_MS = 60 * 60_000;

/**
 * Picks up what the wake-ups missed.
 *
 * Wakes are at-least-once but delivered by a pod that can die between
 * writing a row and sending the wake, and timers are only as good as the
 * thing that fires them. This runs on a schedule and asks the store four
 * questions: which steps stopped heartbeating, which timers are due, which
 * runs are not finished and have nothing to wait for, which groups have a
 * caller that went quiet. Each answer becomes a wake. Everything it does
 * is also done on the fast path, so a sweep finding nothing is the normal
 * case and a sweep finding something is a repair.
 */
@Injectable()
export class Sweeper {
  private readonly logger = new Logger(Sweeper.name);

  static logFailure(error: unknown): void {
    new Logger(Sweeper.name).warn(`a repair failed; the next sweep tries it again: ${String(error)}`);
  }

  constructor(
    @Inject(HARNESS_STORE) private readonly store: HarnessStore,
    @Inject(CONTINUATION_SCHEDULER) private readonly scheduler: ContinuationScheduler,
    private readonly harness: Harness,
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly collections: CollectionService,
    @Inject(RESOURCE_QUEUE_STORE) private readonly queue: ResourceQueueStore,
    private readonly ledger: ResourceLedger,
    @Inject(LLM_CACHE) private readonly cache: LlmCache,
    @Inject(WAKE_DEDUPE) private readonly dedupe: WakeDedupe,
    @Inject(RUN_WATCHER_REGISTRY) private readonly watchers: RunWatcherRegistry,
    @Inject(STREAM_LOG) private readonly streamLog: StreamLog,
    @Inject(STREAM_LOG_RETENTION_MS) private readonly streamLogRetentionMs: number,
    @Inject(USAGE_LEDGER) private readonly usage: UsageLedger,
    private readonly toolHandOuts: ToolHandOuts,
  ) {}

  /**
   * Sweeps if no other pod is: every pod runs the timer, and the one
   * holding the sweep lease does the work. The lease is a little shorter than
   * the interval, so a pod that has gone is replaced at the next tick.
   */
  async sweepIfMine(leaseMs = SWEEP_LEASE_MS): Promise<Awaited<ReturnType<Sweeper['sweep']>> | null> {
    const acquire = () => this.store.acquireSweepLease(this.harness.podId, leaseMs);
    if (!(await acquire())) return null;
    return this.sweep({ renew: acquire, budgetMs: leaseMs - SWEEP_MARGIN_MS });
  }

  /**
   * One sweep. Repairs that change the rows they come from (a lost frame
   * reclaimed, a timer fired, a group closed, a reservation's lease lapsed) are
   * taken in batches until one comes back short or the budget is spent, so a
   * backlog after an outage clears in one sweep rather than BATCH every 30s.
   * Those that only send something (a wake, a drain) take one larger batch:
   * the rows stay as they are until the work they ask for happens, and a
   * second look would send the same again. The lease is renewed between
   * stages; a sweeper that has lost it stops.
   */
  async sweep(options: { renew?: () => Promise<boolean>; budgetMs?: number } = {}): Promise<{
    lostFrames: number;
    firedInterrupts: number;
    wokeRuns: number;
    closedGroups: number;
    flushedCollections: number;
    waitersRestored: number;
    drains: number;
    lapsedReservations: number;
    renewedReservations: number;
    cachePruned: number;
    streamLogPruned: number;
    reservationsPruned: number;
    queuesPruned: number;
    usageRolledUp: number;
    toolCallsRequeued: number;
  }> {
    const now = this.clock.now();
    const deadline = Date.now() + (options.budgetMs ?? Number.POSITIVE_INFINITY);
    const result = {
      lostFrames: 0,
      firedInterrupts: 0,
      wokeRuns: 0,
      closedGroups: 0,
      flushedCollections: 0,
      waitersRestored: 0,
      drains: 0,
      lapsedReservations: 0,
      renewedReservations: 0,
      cachePruned: 0,
      streamLogPruned: 0,
      reservationsPruned: 0,
      queuesPruned: 0,
      usageRolledUp: 0,
      toolCallsRequeued: 0,
    };
    const stages: (() => Promise<void>)[] = [
      async () => {
        result.lostFrames = await untilShort(deadline, () => this.store.expiredRunningFrames(now, BATCH), (frame) => this.harness.reclaimLostFrame(frame));
      },
      async () => {
        result.firedInterrupts = await untilShort(deadline, () => this.store.dueInterrupts(now, BATCH), (interrupt) => this.harness.fireDue(interrupt));
      },
      async () => {
        const runs = await this.store.runsNeedingWake(now, SEND_BATCH);
        // One never advanced keeps its place behind runs under way.
        await sweepEach(runs, (run) => this.scheduler.wake(run.id, { priority: run.startedAt ? 'ongoing' : 'new' }));
        result.wokeRuns = runs.length;
      },
      async () => {
        result.closedGroups = await untilShort(
          deadline,
          () => this.store.staleOpenGroups(new Date(now.getTime() - GROUP_STALE_MS), BATCH),
          async (group) => {
            await this.store.closeGroup(group.tenantId, group.groupKey);
            await this.harness.settleGroupIfDone(group.tenantId, group.groupKey);
          },
        );
      },
      async () => {
        // Collections whose cron has come due: flushed into runs of their workflow.
        result.flushedCollections = await this.collections.flushDue(BATCH);
      },
      async () => {
        // Before the drains, so a waiter put back is drained this sweep.
        result.waitersRestored = (await this.queue.reconcile?.(now)) ?? 0;
      },
      async () => {
        // Drains whose booked wake was lost, whose drain's pod died, or whose waiter
        // parked in the gap after a drain had looked.
        const drains = await this.queue.dueDrains(now, SEND_BATCH);
        await sweepEach(drains, (key) => this.scheduler.drain(key));
        result.drains = drains.length;
      },
      async () => {
        // Queued tool calls whose worker went quiet, or whose push never arrived.
        for (let pass = 0; pass < MAX_PASSES; pass += 1) {
          const requeued = await this.toolHandOuts.requeueLapsed(BATCH);
          result.toolCallsRequeued += requeued;
          if (requeued < BATCH || Date.now() >= deadline) return;
        }
      },
      async () => {
        for (let pass = 0; pass < MAX_PASSES; pass += 1) {
          const swept = await this.ledger.sweepLapsed(BATCH);
          result.lapsedReservations += swept.lapsed;
          result.renewedReservations += swept.renewed;
          if (swept.lapsed + swept.renewed < BATCH || Date.now() >= deadline) return;
        }
      },
      async () => {
        result.cachePruned = await this.cache.prune(now, PRUNE_BATCH);
        // A dedupe key outlives its wake by an hour, long past any redelivery of it.
        await this.dedupe.prune(new Date(now.getTime() - 60 * 60_000));
        // Lapsed watches already count for nothing; this only keeps the table small.
        await this.watchers.prune();
        result.streamLogPruned = await this.streamLog.prune(new Date(now.getTime() - this.streamLogRetentionMs), PRUNE_BATCH);
        result.reservationsPruned = await this.ledger.pruneSettled(new Date(now.getTime() - RESERVATION_RETENTION_MS), PRUNE_BATCH);
        result.queuesPruned = await this.queue.pruneIdle(new Date(now.getTime() - QUEUE_IDLE_MS), PRUNE_BATCH);
        // Once a day has something to do; every other sweep is one indexed no-op.
        result.usageRolledUp = await this.usage.rollUp(now);
      },
    ];
    for (const stage of stages) {
      if (options.renew && !(await options.renew())) {
        this.logger.warn('lost the sweep lease part way; leaving the rest to its holder');
        break;
      }
      await stage();
    }

    const depth = await this.queue.depth();
    Metrics.ResourceWaiters.set({ owner: 'tenant' }, depth.tenant);
    Metrics.ResourceWaiters.set({ owner: 'platform' }, depth.platform);

    const repaired =
      result.lostFrames + result.firedInterrupts + result.wokeRuns + result.closedGroups + result.flushedCollections + result.waitersRestored + result.drains + result.lapsedReservations + result.toolCallsRequeued;
    if (repaired > 0) this.logger.log(`swept: ${JSON.stringify(result)}`);
    return result;
  }
}

/** Takes `fetch`'s batches, CONCURRENCY at a time, until one comes back short or `deadline` passes. */
async function untilShort<T>(deadline: number, fetch: () => Promise<T[]>, handle: (item: T) => Promise<unknown>): Promise<number> {
  let total = 0;
  // Bounded too: a repair that keeps failing leaves its row where the next fetch finds it.
  for (let pass = 0; pass < MAX_PASSES; pass += 1) {
    const batch = await fetch();
    await sweepEach(batch, handle);
    total += batch.length;
    if (batch.length < BATCH || Date.now() >= deadline) break;
  }
  return total;
}

/** `handle` over `items`, CONCURRENCY at a time, each failure logged. */
export function sweepEach<T>(items: readonly T[], handle: (item: T) => Promise<unknown>): Promise<void> {
  return forEachConcurrently(items, CONCURRENCY, handle, (error) => Sweeper.logFailure(error));
}

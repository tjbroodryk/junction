import { Inject, Injectable, Logger } from '@nestjs/common';
import { observe } from '@junction/observability';
import { classify } from '../domain/classify-error.js';
import { CLOCK, POD_ID, type Clock } from '../../kernel/index.js';
import { DEFAULT_LEASES } from '../../leases.js';
import { ownerKind } from '../../limits/domain/resource-key.js';
import { ErrorKinds, FencedOut, HandedOver, StepCancelled, PodStopping } from '../domain/errors.js';
import { FrameKeys, fenceOf, type Frame, type FrameFence, type PlannedFrame, type RunError } from '../domain/frame.js';
import type { Interrupt } from '../domain/interrupt.js';
import { StepKinds, type Orchestrator, type Plan, type Reservation, type RunState, type Step, type StepExecutor, type StepScratch } from '../domain/orchestrator.js';
import { admission } from './executors/admit.executor.js';
import { toolRetries, retryTimes } from './executors/tool-retry.executor.js';
import { toolApprovals } from './executors/tool-approved.executor.js';
import { backoffMs, mayRetry, resolveRetry } from '../domain/retry.js';
import { isTerminalRun, pausedBy, type ProcessKind, type Run } from '../domain/run.js';
import { EVENT_BUS, EVENT_PUBLISHER, type EventBus, type EventPublisher } from '../../event-bus/application/event-bus.js';
import type { NewBusEvent } from '../../event-bus/domain/bus-event.js';
import { HarnessEvents, interruptEvent, runEvent } from './events.js';
import { Metrics } from '../../observability/metrics.js';
import { InterruptService } from './interrupt.service.js';
import { APPROVED_BY_OVERRIDE, overridesSay } from '../domain/approval.js';
import {
  CONTINUATION_SCHEDULER,
  HARNESS_STORE,
  RUN_PAUSE_STORE,
  TRANSCRIPT_STORE,
  type ContinuationScheduler,
  type HarnessStore,
  type RunPauseStore,
  type TranscriptStore,
} from './ports.js';
import { CANCELLED_CALL, FAILED_CALL, turnMessageId, turnMessagePrefix } from '../domain/turn-message.js';
import type { LlmStepOutput } from '../domain/llm.js';
import { ConversationMessages } from './conversation-messages.js';
import { deliveredUpTo } from './orchestrators/agent.orchestrator.js';
import { mergeClaims, usageOf, type ResourceClaim } from '../domain/resources.js';
import { Together } from './together.js';
import { ResourceAdmission, type Admission, type AdmissionTogether } from './resource-admission.js';
import { RunService } from './run.service.js';
import { RunSignals } from './run-signals.js';

/** Steps executed in one advance before the run is handed back to the scheduler. */
const MAX_ITERATIONS = 100;
/** How soon a step whose admission could not reach the limiter asks again. */
const ADMISSION_RETRY_MS = 2_000;

/**
 * The harness's clocks. Leases are how a dead pod is noticed when nothing
 * faster is (`JUNCTION_LIVENESS=lease`, as on Lambda), so a deployment
 * that relies on them may want them shorter; each is renewed at a third of
 * its length, so a shorter lease is more writes.
 */
/** A step's one check-in with the steps admitted together with it. */
interface Meet {
  join(frame: Frame, claims: ResourceClaim[], handsOut?: boolean): Promise<Admission>;
  skip(): void;
}

export interface HarnessTiming {
  /** How long an advance may hold a run before another pod may take it. */
  runLeaseMs: number;
  /** How long a step may go without a heartbeat before it is called lost. */
  frameLeaseMs: number;
  /**
   * What an advance with a deadline keeps in hand: it starts no step with
   * less than this left, and hands the run back instead. The longest a step
   * is expected to take; a model call that runs past the deadline is cut off
   * and retried.
   */
  advanceBudgetMs: number;
}

export const HARNESS_TIMING = Symbol('HarnessTiming');

export const DEFAULT_HARNESS_TIMING: HarnessTiming = { runLeaseMs: DEFAULT_LEASES.runMs, frameLeaseMs: DEFAULT_LEASES.frameMs, advanceBudgetMs: 120_000 };

export interface AdvanceOptions {
  /**
   * When whatever is running this advance stops it: a Lambda invocation's
   * timeout, a push request's deadline. Before then the run is
   * handed back with a wake, so the next step starts somewhere with time.
   */
  deadline?: Date;
}

export const ORCHESTRATORS = Symbol('Orchestrators');
export const EXECUTORS = Symbol('Executors');

export type OrchestratorRegistry = Record<ProcessKind, Orchestrator>;
export type ExecutorRegistry = Record<string, StepExecutor>;

/**
 * The state machine. One method matters: `advance(runId)`.
 *
 * Lease the run, load what is recorded, ask its orchestrator what comes next,
 * execute exactly that, record it, loop. Stop when the run is waiting on
 * something, when it has finished, or when a budget runs out. Everything a
 * later advance needs is in the store before this one returns, so it does not
 * matter which pod the later one runs on or how long until it does.
 *
 * What is deliberately *not* here: a journal of this method's own execution.
 * The frames are the journal, keyed by what they are rather than by the order
 * a function happened to call things in — which is what lets a plan be
 * recomputed from state rather than replayed, and what lets the scheduler be
 * swapped without touching any of it.
 */
@Injectable()
export class Harness {
  private readonly logger = new Logger(Harness.name);
  /** Steps running on this pod by frame id, so a cancel can abort them in place. */
  private readonly inFlight = new Map<string, { runId: string; abort: AbortController }>();
  /** Runs this pod is advancing right now. Two wakes for one run collapse here before the store is asked. */
  private readonly advancing = new Set<string>();
  /** Runs whose lease this pod found it no longer holds. Their loops stop at the next step. */
  private readonly lostRuns = new Set<string>();
  /** Set by `shutdown`: no new advances, and the ones running hand their run back at the next step. */
  private stopping = false;

  constructor(
    @Inject(HARNESS_STORE) private readonly store: HarnessStore,
    @Inject(TRANSCRIPT_STORE) private readonly transcript: TranscriptStore,
    @Inject(CONTINUATION_SCHEDULER) private readonly scheduler: ContinuationScheduler,
    @Inject(ORCHESTRATORS) private readonly orchestrators: OrchestratorRegistry,
    @Inject(EXECUTORS) private readonly executors: ExecutorRegistry,
    private readonly interrupts: InterruptService,
    private readonly runs: RunService,
    @Inject(EVENT_PUBLISHER) private readonly events: EventPublisher,
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly admission: ResourceAdmission,
    @Inject(EVENT_BUS) bus: EventBus,
    @Inject(RUN_PAUSE_STORE) private readonly pauses: RunPauseStore,
    @Inject(POD_ID) readonly podId: string,
    @Inject(HARNESS_TIMING) private readonly timing: HarnessTiming,
    private readonly signals: RunSignals,
    private readonly messages: ConversationMessages,
  ) {
    // The pod holding the run's lease is the only one that can stop its step,
    // and a wake sent to any pod just finds the lease taken. Broadcast reaches
    // the holder wherever it is.
    bus.subscribe({
      name: 'harness-cancel',
      delivery: 'broadcast',
      topics: [HarnessEvents.RunCancelRequested],
      handle: (event) => {
        if (!event.key) return;
        const reason = typeof event.payload.reason === 'string' ? event.payload.reason : 'cancelled';
        this.abortInFlight(event.key, reason);
      },
    });
  }

  async advance(runId: string, options: AdvanceOptions = {}): Promise<'advanced' | 'busy' | 'missing'> {
    // Thrown rather than answered: every scheduler retries a failed delivery,
    // and the retry belongs on a pod that is staying.
    if (this.stopping) throw new PodStopping();
    if (this.advancing.has(runId)) {
      // Let go already, though not yet off `advancing`: nobody will read the note.
      if (!(await this.store.requestWake(runId)).held) await this.scheduler.wake(runId);
      return 'busy';
    }
    this.advancing.add(runId);
    let advanced: { outcome: 'advanced' | 'busy' | 'missing'; wake: boolean };
    try {
      advanced = await observe('harness.advance', () => this.advanceLeased(runId, options.deadline ?? null));
    } finally {
      this.advancing.delete(runId);
    }
    // Only once it is off `advancing`: a wake sent before could come straight
    // back to this pod, be taken for a wake during the advance, and be left
    // as a request on a run nobody holds any more.
    if (advanced.wake) await this.scheduler.wake(runId);
    return advanced.outcome;
  }

  private async advanceLeased(runId: string, deadline: Date | null): Promise<{ outcome: 'advanced' | 'busy' | 'missing'; wake: boolean }> {
    const leased = await this.store.acquireRunLease(runId, this.podId, this.leaseEnd(this.timing.runLeaseMs));
    if (!leased) {
      const run = await this.store.getRun(runId);
      if (!run) return { outcome: 'missing', wake: false };
      if (isTerminalRun(run.status)) return { outcome: 'advanced', wake: false };
      // Somebody else has it. Leave a note so they loop once more before
      // letting go, which is what turns two racing wakes into one extra
      // iteration instead of a lost one. Let go before the note landed, they
      // will not see it: wake it again ourselves.
      const { held } = await this.store.requestWake(runId);
      return { outcome: 'busy', wake: !held };
    }

    // A renewal still in flight when this advance lets go comes back "not
    // ours" because it has been released, not lost. Heard then, it would
    // leave the run marked lost for the next advance of it, which would stop
    // on sight. Only a renewal answered while this advance holds the run counts.
    let holding = true;
    const heartbeat = setInterval(() => {
      void this.store.renewRunLease(runId, this.podId, this.leaseEnd(this.timing.runLeaseMs)).then((held) => {
        // Another pod was told this one had gone, and may already be
        // advancing the run. Two loops on one run is what the lease prevents.
        if (held || !holding) return;
        this.lostRuns.add(runId);
        this.abortRun(runId, new FencedOut(`the lease on ${runId}`));
      });
    }, this.timing.runLeaseMs / 3);

    let release: Parameters<HarnessStore['releaseRunLease']>[2] = {};
    const budget = { deadline, spent: false };
    let wake = false;
    try {
      release = await this.loop(runId, budget);
    } catch (error) {
      // A bug in the harness itself, not in a step: steps never throw out of
      // `executeStep`. Hand the run back and let the next wake try again.
      this.logger.error(`advance ${runId} threw: ${String(error)}`, error instanceof Error ? error.stack : undefined);
      release = { nextWakeAt: new Date(this.clock.now().getTime() + 5_000) };
      await this.scheduler.wake(runId, { delayMs: 5_000, dedupeKey: `${runId}:crash:${Math.floor(this.clock.now().getTime() / 5_000)}` });
    } finally {
      holding = false;
      clearInterval(heartbeat);
      this.lostRuns.delete(runId);
      // An advance that let go without parking the run or ending it (out of
      // time, stopping, out of iterations, told it had lost the lease) has
      // not said when to look again: now. The sweeper finds runs by that,
      // so a run this leaves `running` and unwatched is never stranded.
      if (release.status === undefined && release.nextWakeAt === undefined) release = { ...release, nextWakeAt: this.clock.now() };
      const { due } = await this.store.releaseRunLease(runId, this.podId, release);
      // Stopping, or out of time: the wake is for a pod with time to carry on.
      // Due: a resolution landed, or a wake was asked for, while it was held, and
      // left the wake to us. Sent by `advance`, once the run is no longer this pod's.
      wake = due || this.stopping || budget.spent;
    }
    return { outcome: 'advanced', wake };
  }

  private async loop(runId: string, budget: { deadline: Date | null; spent: boolean }): Promise<Parameters<HarnessStore['releaseRunLease']>[2]> {
    for (let iteration = 0; iteration < MAX_ITERATIONS; iteration += 1) {
      // All three hand the run back; `advanceLeased` wakes it once the lease is released.
      if (this.lostRuns.has(runId) || this.stopping) return {};
      if (budget.deadline && budget.deadline.getTime() - this.clock.now().getTime() < this.timing.advanceBudgetMs) {
        budget.spent = true;
        return {};
      }
      // Postgres's pauses are read in the load; Redis's are asked for once the run's tenant and group are known.
      const loaded = await this.store.loadRunForPlanning(runId, { readPause: this.pauses.inSql });
      if (!loaded) return {};
      const { paused: pausedInSql, ...recorded } = loaded;
      const state: RunState = { ...recorded, now: this.clock.now() };
      const { run, frames, interrupts } = state;

      if (isTerminalRun(run.status)) return {};

      if (run.cancelRequestedAt) {
        await this.finalize(run, frames, { status: 'cancelled' });
        return {};
      }

      // Between steps, with no wake booked: resuming wakes it. Resolutions and
      // fired deadlines still land meanwhile, and are read once it moves.
      const paused = this.pauses.inSql ? pausedInSql : pausedBy(await this.pauses.list(run.tenantId), run.groupKey) !== null;
      if (paused) {
        await this.emit([runEvent({ ...run, status: 'waiting' }, 'waiting')]);
        return { status: 'waiting', nextWakeAt: null };
      }

      // Timers that have come due resolve here rather than in the sweeper, so
      // a run that is awake anyway does not wait for the next sweep. A
      // `resource` wait has no due time: the drain resolves it.
      const dueTimers = interrupts.filter(
        (interrupt) =>
          interrupt.status === 'open' &&
          firesWhenDue(interrupt) &&
          interrupt.dueAt !== null &&
          interrupt.dueAt.getTime() <= state.now.getTime(),
      );
      if (dueTimers.length > 0) {
        const firedAt = state.now.toISOString();
        const { interrupts: fired } = await this.store.resolveInterrupts({ resolutions: dueTimers.map((timer) => ({ id: timer.id, resolution: { firedAt } })), resolvedBy: null });
        await this.emit(fired.map(interruptEvent));
        continue;
      }

      const expiredDeadlines = interrupts.filter(
        (interrupt) =>
          interrupt.status === 'open' &&
          !firesWhenDue(interrupt) &&
          interrupt.dueAt !== null &&
          interrupt.dueAt.getTime() <= state.now.getTime(),
      );
      if (expiredDeadlines.length > 0) {
        const { interrupts: expired } = await this.store.resolveInterrupts({
          resolutions: expiredDeadlines.map((interrupt) => ({ id: interrupt.id, resolution: { expired: true } })),
          resolvedBy: null,
          status: 'expired',
        });
        await this.emit(expired.map(interruptEvent));
        await this.admission.closed(expired);
        continue;
      }

      // Approvals the run's overrides now clear: an `allow` set since they
      // opened. The click clears what it finds; this clears what it raced, a
      // call dispatched under the old overrides, the next time the run moves.
      const cleared = interrupts.filter(
        (interrupt) => interrupt.status === 'open' && interrupt.kind === 'approval' && overridesSay(run.approvals, String(interrupt.payload.toolName)) === 'allow',
      );
      if (cleared.length > 0) {
        for (const approval of cleared) await this.interrupts.resolve(run.tenantId, approval.id, { approved: true }, APPROVED_BY_OVERRIDE);
        continue;
      }

      const admit = admission(state);
      if (admit.type === 'wait') return this.park(state);
      if (admit.type === 'fail') {
        await this.finalize(run, frames, { status: 'failed', error: admit.frame.error ?? undefined });
        return {};
      }
      if (admit.type === 'execute') {
        await this.executeStep(run, admit.step, interrupts);
        continue;
      }

      // Tool calls the caller asked to retry, whose backoff is up, and
      // approved calls still to claim their resources. The orchestrator never
      // sees them: to it the call is simply still open.
      const retries = [...toolRetries(state), ...toolApprovals(state)];
      if (retries.length > 0) {
        await Together.run(run.id, () => Promise.all(retries.map((step) => this.executeStep(run, step, interrupts))));
        continue;
      }

      const orchestrator = this.orchestrators[run.processKind];
      if (!orchestrator) {
        await this.finalize(run, frames, {
          status: 'failed',
          error: { kind: ErrorKinds.UnknownKind, message: `No orchestrator for process kind "${run.processKind}"`, terminal: true },
        });
        return {};
      }

      let plan: Plan;
      try {
        plan = await orchestrator.plan(state);
      } catch (error) {
        const classified = classify(error);
        await this.finalize(run, frames, {
          status: 'failed',
          error: { kind: classified.kind, message: classified.message, terminal: true },
        });
        return {};
      }

      switch (plan.type) {
        case 'complete':
          await this.finalize(run, frames, { status: 'completed', output: plan.output });
          return {};
        case 'fail':
          await this.finalize(run, frames, { status: 'failed', error: plan.error });
          return {};
        case 'wait':
          return this.park(state);
        case 'execute': {
          if (plan.steps.length === 0) return this.park(state);
          // Side by side, their first asks for capacity go as one.
          if (plan.steps.length === 1) {
            await this.executeStep(run, plan.steps[0]!, interrupts);
            continue;
          }
          const together = this.admission.together(run, plan.steps.length, interrupts);
          // Their writes go together too: one statement opens all their frames, and so on.
          await Together.run(run.id, () => Promise.all(plan.steps.map((step) => this.executeStep(run, step, interrupts, together))));
          continue;
        }
        default:
          return {};
      }
    }

    // Budget spent with more to do. Hand it back rather than hold the lease
    // for a run that is hot: another wake is cheap and lets the scheduler
    // interleave other runs.
    await this.scheduler.wake(runId);
    return {};
  }

  /**
   * One step, one frame, errors classified into a retry or a failure.
   *
   * Never throws. A step that fails terminally fails its frame and the
   * orchestrator decides what that means for the run; one that fails retryably is
   * parked in `retry_wait` with a due time the scheduler is told about.
   */
  /**
   * One step, with a signal when its attempt starts and when it ends,
   * whichever way: what readers show of steps moves on these, not on a timer.
   */
  private async executeStep(run: Run, step: Step, loaded: readonly Interrupt[], together?: AdmissionTogether): Promise<void> {
    let opened: string | null = null;
    // Each step checks in with `together` once: joining with its claims, or
    // skipping as soon as it knows it will not, so the others are not kept
    // waiting on a step that admits nothing.
    let checkedIn = false;
    const meet: Meet | undefined = together && {
      join: (frame, claims, handsOut) => {
        checkedIn = true;
        return together.join(frame, claims, handsOut);
      },
      skip: () => {
        if (checkedIn) return;
        checkedIn = true;
        together.skip();
      },
    };
    try {
      await this.runStep(
        run,
        step,
        loaded,
        (frameId) => {
          opened = frameId;
          this.stepMoved(run, frameId, 'started');
        },
        meet,
      );
    } finally {
      meet?.skip();
      if (opened) this.stepMoved(run, opened, 'ended');
    }
  }

  private stepMoved(run: Run, frameId: string, phase: 'started' | 'ended'): void {
    void this.signals.stepMoved(run, frameId, phase).catch((error: unknown) => this.logger.warn(`Could not signal step.${phase}: ${String(error)}`));
  }

  /** `loaded`: the run's interrupts as this round of the advance read them. */
  private async runStep(run: Run, step: Step, loaded: readonly Interrupt[], started: (frameId: string) => void, meet?: Meet): Promise<void> {
    const { frame, reused } = await this.store.openFrame({
      runId: run.id,
      tenantId: run.tenantId,
      key: step.key,
      kind: step.kind,
      input: step.input,
      leaseMs: this.timing.frameLeaseMs,
      leasedBy: this.podId,
    });
    if (reused) return meet?.skip();
    started(frame.id);
    const fence = fenceOf(frame);

    const executor = this.executors[step.kind];
    if (!executor) {
      meet?.skip();
      await this.store.finishFrame(
        frame.id,
        { status: 'failed', error: { kind: ErrorKinds.UnknownStep, message: `No executor for step kind "${step.kind}"`, terminal: true } },
        fence,
      );
      return;
    }

    const scratch: StepScratch = new Map();
    // What the step books can fail as its work can (no credential for the model, a lookup down), and
    // is classified the same way. Thrown past here, it would escape the step and the advance would
    // take it for a crash, waking the run to try again every few seconds, never failing it.
    let asked: ResourceClaim[];
    try {
      asked = (await executor.claims?.(step, { run, frame, scratch })) ?? [];
    } catch (error) {
      meet?.skip();
      await this.failOrRetry(run, step, frame, fence, error, this.clock.now().getTime());
      return;
    }
    const claims = mergeClaims([...asked, ...(step.claims ?? [])]);
    let reservationId: string | null = null;
    if (claims.length === 0) meet?.skip();
    if (claims.length > 0) {
      let admission: Admission;
      try {
        const handsOut = executor.handsOut?.(step, { run }) ?? false;
        admission = meet ? await meet.join(frame, claims, handsOut) : await this.admission.admit(run, frame, claims, loaded, handsOut);
      } catch (error) {
        // The limiter or its queue could not be reached (Redis gone, say).
        // Not the step's failure: it waits as a booked step waits, on the
        // same attempt, and asks again. Left running, its lease would lapse
        // and the reclaim would spend an attempt, and an outage would fail runs.
        this.logger.warn(`admission for ${frame.key} of ${run.id} failed, asking again in ${ADMISSION_RETRY_MS}ms: ${String(error)}`);
        Metrics.ResourceWaits.inc({ owner: ownerKind(claims[0]!.key), reason: 'unavailable' });
        await this.store.finishFrame(frame.id, { status: 'resource_wait', nextAttemptAt: new Date(this.clock.now().getTime() + ADMISSION_RETRY_MS) }, fence);
        return;
      }
      if (admission.outcome === 'parked') return;
      if (admission.outcome === 'impossible') {
        await this.store.finishFrame(frame.id, { status: 'failed', error: { kind: ErrorKinds.LimitImpossible, message: admission.message, terminal: true } }, fence);
        return;
      }
      reservationId = admission.reservationId;
    }

    const abort = new AbortController();
    this.inFlight.set(frame.id, { runId: run.id, abort });
    // Also the fallback for a lost `run.cancel_requested` broadcast.
    const fencedOut = (what: string) => {
      if (!abort.signal.aborted) abort.abort(new FencedOut(what));
    };
    // When the lease was last renewed, by the timer or the step: a step that
    // beats on every chunk it streams renews no more often than this needs.
    let renewedAt = this.clock.now().getTime();
    const heartbeat = setInterval(() => {
      renewedAt = this.clock.now().getTime();
      void this.store.renewFrameLease(frame.id, this.leaseEnd(this.timing.frameLeaseMs), fence).then((held) => {
        if (!held) fencedOut(`frame ${frame.key} of ${run.id}`);
      });
      void this.store.getRun(run.id).then((latest) => {
        if (latest?.cancelRequestedAt && !abort.signal.aborted) {
          abort.abort(new StepCancelled(latest.cancelReason ?? 'cancelled'));
        }
      });
    }, this.timing.frameLeaseMs / 3);

    const startedAt = this.clock.now().getTime();
    // How this attempt ended, for the step metrics; set on every path below.
    let ended: 'completed' | 'failed' | 'retry' | 'cancelled' | 'fenced' | 'handed_over' = 'failed';
    Metrics.StepsInFlight.inc({});
    try {
      const outcome = await executor.execute(step, {
        run,
        frame,
        signal: abort.signal,
        now: () => this.clock.now(),
        heartbeat: async () => {
          const now = this.clock.now().getTime();
          if (now - renewedAt < this.timing.frameLeaseMs / 6) return;
          renewedAt = now;
          if (!(await this.store.renewFrameLease(frame.id, this.leaseEnd(this.timing.frameLeaseMs), fence))) throw new FencedOut(`frame ${frame.key} of ${run.id}`);
        },
        checkpoint: async (data) => {
          if (!(await this.store.setFrameCheckpoint(frame.id, data, fence))) throw new FencedOut(`frame ${frame.key} of ${run.id}`);
        },
        reservation: reservationId ? { id: reservationId, claims } : null,
        scratch,
      });
      const finished = await this.store.finishFrame(frame.id, { status: 'completed', output: outcome.output }, fence);
      ended = finished ? 'completed' : 'fenced';
      // Reclaimed while the work completed: the next attempt is the one that counts.
      if (finished && outcome.turn) {
        await this.store.updateRun(run.id, { turnsCompleted: run.turnsCompleted + 1 });
      }
      if (reservationId && !outcome.held) await this.admission.settle(reservationId, claims, outcome.usage ?? null);
    } catch (error) {
      if (reservationId) await this.settleFailed(reservationId, claims, error);
      const reason: unknown = abort.signal.aborted ? abort.signal.reason : error;
      if (reason instanceof FencedOut || error instanceof FencedOut) {
        ended = 'fenced';
        this.logger.warn(`frame ${frame.key} of ${run.id} abandoned on ${this.podId}: another pod has it`);
        return;
      }
      if (reason instanceof HandedOver) {
        ended = 'handed_over';
        await this.store.finishFrame(
          frame.id,
          {
            status: 'retry_wait',
            error: { kind: ErrorKinds.LostPod, message: `Handed over: ${reason.reason}.`, terminal: false },
            nextAttemptAt: this.clock.now(),
          },
          fence,
        );
        return;
      }
      if (abort.signal.aborted || error instanceof StepCancelled) {
        ended = 'cancelled';
        await this.store.finishFrame(frame.id, { status: 'cancelled', error: { kind: ErrorKinds.Cancelled, message: 'cancelled', terminal: true } }, fence);
        return;
      }
      ended = await this.failOrRetry(run, step, frame, fence, error, startedAt);
    } finally {
      clearInterval(heartbeat);
      this.inFlight.delete(frame.id);
      Metrics.StepsInFlight.dec({});
      Metrics.StepDuration.observe({ step: step.kind, outcome: ended }, (this.clock.now().getTime() - startedAt) / 1_000);
    }
  }

  /** A step's error, classified: the frame failed, or parked in `retry_wait` while its policy allows another attempt. */
  private async failOrRetry(run: Run, step: Step, frame: Frame, fence: FrameFence, error: unknown, startedAt: number): Promise<'failed' | 'retry'> {
    const classified = classify(error);
    const runError: RunError = {
      kind: classified.kind,
      message: classified.message,
      terminal: classified.terminal,
    };
    const policy = resolveRetry(step.retry);
    const elapsed = this.clock.now().getTime() - frame.startedAt.getTime();
    const retry = !classified.terminal && mayRetry(policy, frame.attempt, elapsed);
    Metrics.StepFailures.inc({ step: step.kind, kind: classified.kind, terminal: String(!retry) });
    if (!retry) {
      this.logger.warn(`frame ${frame.key} of ${run.id} failed: ${classified.kind} — ${classified.message}`);
      await this.store.finishFrame(frame.id, { status: 'failed', error: runError }, fence);
      return 'failed';
    }
    Metrics.StepRetries.inc({ step: step.kind, kind: classified.kind });
    const delay = classified.retryAfterMs ?? backoffMs(policy, frame.attempt);
    const nextAttemptAt = new Date(this.clock.now().getTime() + delay);
    if (!(await this.store.finishFrame(frame.id, { status: 'retry_wait', error: runError, nextAttemptAt }, fence))) return 'retry';
    await this.store.recordFrameEvent(frame.id, 'retry', { attempt: frame.attempt, kind: classified.kind, delayMs: delay });
    this.logger.log(
      `frame ${frame.key} of ${run.id} will retry in ${Math.round(delay / 1000)}s (${classified.kind}, attempt ${frame.attempt}, took ${this.clock.now().getTime() - startedAt}ms)`,
    );
    return 'retry';
  }

  /**
   * The run is over. Close what it was waiting on, tell the parent, settle
   * the group. Order matters: the parent must not see the child finished
   * before the child's row says so.
   */
  private async finalize(
    run: Run,
    frames: PlannedFrame[],
    outcome: { status: 'completed' | 'failed' | 'cancelled'; output?: unknown; error?: RunError },
  ): Promise<void> {
    const cancelled = await this.store.cancelOpenInterrupts(run.id, outcome.status);
    await this.emit(cancelled.map(interruptEvent));
    await this.admission.closed(cancelled);
    await this.settleAdmission(frames);
    for (const interrupt of cancelled) {
      if (interrupt.kind === 'sub_run' && typeof interrupt.payload.childRunId === 'string') {
        await this.runs.cancel(run.tenantId, interrupt.payload.childRunId, `parent run ${outcome.status}`).catch((error: unknown) =>
          this.logger.warn(`could not cancel child ${String(interrupt.payload.childRunId)}: ${String(error)}`),
        );
      }
    }
    if (outcome.status === 'cancelled') {
      await this.admission.cancelled(run, frames);
      for (const frame of frames) {
        if (frame.status === 'running' || frame.status === 'retry_wait' || frame.status === 'resource_wait') {
          this.inFlight.get(frame.id)?.abort.abort(new StepCancelled(run.cancelReason ?? 'cancelled'));
          await this.store.finishFrame(frame.id, {
            status: 'cancelled',
            error: { kind: ErrorKinds.Cancelled, message: run.cancelReason ?? 'cancelled', terminal: true },
          });
        }
      }
    }
    if (outcome.status !== 'completed' && run.conversationId) await this.settleLastTurn(run, run.conversationId, frames, outcome.status);

    const end = () =>
      this.store.updateRun(run.id, {
        status: outcome.status,
        output: outcome.output ?? null,
        error: outcome.error ?? null,
        endedAt: this.clock.now(),
        nextWakeAt: null,
      });
    // With what was sent to its conversation, the next run there starts as this one ends.
    const updated = await this.messages.finish(run, outcome.status, deliveredUpTo({ frames }), end);
    const final = updated ?? run;
    await this.emit([runEvent(final, outcome.status)]);

    if (run.parentInterruptId) {
      await this.interrupts.resolveSubRun(run.parentInterruptId, {
        status: outcome.status,
        output: outcome.output ?? null,
        error: outcome.error ?? null,
      });
    }

    if (run.groupKey) await this.settleGroupIfDone(run.tenantId, run.groupKey);
  }

  /**
   * The transcript as a run that did not complete leaves it, so the next run
   * on the conversation sends a prompt the provider takes. Only the last
   * turn can be unfinished: a turn is taken once the one before it is done.
   * `frames` are as they were before `finalize` cancelled any.
   *
   * - Its executor stopped it: the message is settled already, and this
   *   finds nothing to do.
   * - Running with no executor (its pod died): the last snapshot is all
   *   there is, and it is kept as `cancelled`.
   * - Between attempts, or failed: what streamed was a failed attempt's,
   *   and abandoned, as the retry would have.
   * - Done, with tool calls: the calls still open, or never handed out,
   *   are answered with an error.
   *
   * Never fails the finalize: a run that could not tidy its transcript has
   * still ended.
   */
  private async settleLastTurn(run: Run, conversationId: string, frames: PlannedFrame[], status: 'failed' | 'cancelled'): Promise<void> {
    const last = frames.findLast((frame) => frame.kind === StepKinds.llm || frame.kind === StepKinds.extract);
    if (!last) return;
    const errorText = status === 'cancelled' ? CANCELLED_CALL : FAILED_CALL;
    try {
      switch (last.status) {
        case 'completed': {
          const output = last.output as LlmStepOutput | null;
          if (output?.messageId && output.toolCalls.length > 0) await this.transcript.settleTurn(conversationId, output.messageId, errorText);
          return;
        }
        case 'running':
        case 'cancelled':
          await this.transcript.settleTurn(conversationId, turnMessageId(last.id, last.attempt), errorText);
          return;
        case 'retry_wait':
        case 'resource_wait':
        case 'failed':
          await this.transcript.abandonStreaming(conversationId, turnMessagePrefix(last.id));
          return;
      }
    } catch (error) {
      this.logger.warn(`could not settle the last turn of ${run.id}: ${String(error)}`);
    }
  }

  /** A group settles when it is closed and its last root run has finished. */
  async settleGroupIfDone(tenantId: string, groupKey: string): Promise<boolean> {
    // Most finishes land in an open group, or one already settled: no count needed.
    const group = await this.store.getGroup(tenantId, groupKey);
    if (group?.status !== 'closed' || group.settledAt) return false;
    // Each finish in a closed group lands here; counting a million runs on
    // every one of them was most of a load test's database time.
    if (await this.store.groupHasActiveRoots(tenantId, groupKey)) return false;
    const summary = await this.runs.groupSummary(tenantId, groupKey, group).catch(() => null);
    if (!summary?.settled) return false;
    const first = await this.store.markGroupSettled(tenantId, groupKey);
    if (!first) return false;
    await this.interrupts.groupSettled(tenantId, groupKey, { ...summary });
    return true;
  }

  /**
   * Nothing to run now. The orchestrator is asked first, so one branch of a
   * workflow waiting on a person does not hold up another that could run;
   * only when it has nothing does the run park, to be woken by an interrupt
   * resolving, the earliest due time, or a retry coming due. With none of
   * those, a frame is running on a pod that died, and the sweeper turns
   * it into a retry.
   */
  private async park(state: RunState): Promise<Parameters<HarnessStore['releaseRunLease']>[2]> {
    const { run, frames, interrupts } = state;
    const open = interrupts.filter((interrupt) => interrupt.status === 'open');
    // A retry's backoff, or the time a step was booked to run.
    const retries = frames.filter((frame) => frame.status === 'retry_wait' || frame.status === 'resource_wait').map((frame) => frame.nextAttemptAt);
    const nextDue = earliest([...open.map((interrupt) => interrupt.dueAt), ...retries, ...retryTimes(state)]);
    if (open.length > 0) {
      if (nextDue) await this.wakeAt(run.id, nextDue, 'due');
      await this.emit([runEvent({ ...run, status: 'waiting' }, 'waiting')]);
      return { status: 'waiting', nextWakeAt: nextDue };
    }
    if (nextDue) {
      await this.wakeAt(run.id, nextDue, 'retry');
      return { status: 'waiting', nextWakeAt: nextDue };
    }
    return { status: 'waiting', nextWakeAt: new Date(state.now.getTime() + this.timing.frameLeaseMs) };
  }

  /** What the run held for its life goes back with it. */
  private async settleAdmission(frames: PlannedFrame[]): Promise<void> {
    const admitted = frames.find((frame) => frame.key === FrameKeys.admit() && frame.status === 'completed');
    const reservation = admitted?.output as Reservation | null | undefined;
    if (reservation) await this.admission.settle(reservation.id, reservation.claims, null);
  }

  /** A failure that still used capacity says so with `withUsage`; anything else never happened, as far as the bucket is concerned. */
  private async settleFailed(reservationId: string, claims: ResourceClaim[], error: unknown): Promise<void> {
    const usage = usageOf(error);
    if (usage) await this.admission.settle(reservationId, claims, usage);
    else await this.admission.refund(reservationId, claims);
  }

  /**
   * Stops this pod's steps for a run. The aborted step finishes its frame as
   * `cancelled`, and the advance holding the run loops, sees
   * `cancel_requested_at` and finalises.
   */
  private abortInFlight(runId: string, reason: string): void {
    this.abortRun(runId, new StepCancelled(reason));
  }

  private abortRun(runId: string, reason: Error): void {
    for (const step of this.inFlight.values()) {
      if (step.runId === runId && !step.abort.signal.aborted) step.abort.abort(reason);
    }
  }

  /**
   * Gives back every step running here as a retry due now, for another
   * pod to lease: when shutting down past the grace period, or when this
   * pod can no longer prove it is alive and so may be reaped at any moment.
   */
  handOver(reason: string): number {
    let handed = 0;
    for (const step of this.inFlight.values()) {
      if (step.abort.signal.aborted) continue;
      step.abort.abort(new HandedOver(reason));
      handed += 1;
    }
    return handed;
  }

  /**
   * Stops this pod taking runs, and lets the advances it has finish. Each
   * hands its run back at its next step, with a wake for a pod that is
   * staying. Steps still running at `graceMs` are handed over rather than
   * waited for.
   */
  async shutdown(graceMs: number): Promise<{ handedOver: number }> {
    this.stopping = true;
    if (await this.idleWithin(graceMs)) return { handedOver: 0 };
    const handedOver = this.handOver('the pod running it is shutting down');
    await this.idleWithin(10_000);
    return { handedOver };
  }

  private async idleWithin(ms: number): Promise<boolean> {
    const until = Date.now() + ms;
    while (this.advancing.size > 0 && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 50));
    return this.advancing.size === 0;
  }

  /**
   * A frame whose pod has gone is a retry, not a failure: from the sweeper,
   * when its lease ran out, or from the reaper, as soon as the pod was seen
   * to go. Fenced on the frame as it was found, so two pods reclaiming the
   * same frame, or a reclaim racing a new attempt, change it once.
   */
  async reclaimLostFrame(frame: Frame, why = 'The pod running this step stopped heartbeating.'): Promise<boolean> {
    const run = await this.store.getRun(frame.runId);
    if (!run) return false;
    const policy = resolveRetry(undefined);
    const retry = mayRetry(policy, frame.attempt, this.clock.now().getTime() - frame.startedAt.getTime());
    const reclaimed = await this.store.finishFrame(
      frame.id,
      retry
        ? { status: 'retry_wait', error: { kind: ErrorKinds.LostPod, message: why, terminal: false }, nextAttemptAt: this.clock.now() }
        : { status: 'failed', error: { kind: ErrorKinds.LostPod, message: why, terminal: true } },
      fenceOf(frame),
    );
    if (!reclaimed) return false;
    await this.admission
      .abandon(frame)
      .catch((error: unknown) => this.logger.warn(`could not give back what ${frame.key} of ${frame.runId} reserved: ${String(error)}`));
    const owner = await this.store.getRun(frame.runId);
    if (owner) this.stepMoved(owner, frame.id, 'ended');
    await this.scheduler.wake(frame.runId);
    return true;
  }

  /** A timer or deadline the sweeper found due. */
  async fireDue(interrupt: Interrupt): Promise<void> {
    await this.interrupts.fire(interrupt, firesWhenDue(interrupt) ? 'resolved' : 'expired');
  }

  private async wakeAt(runId: string, at: Date, reason: string): Promise<void> {
    const delayMs = Math.max(0, at.getTime() - this.clock.now().getTime());
    await this.scheduler.wake(runId, { delayMs, dedupeKey: `${runId}:${reason}:${at.getTime()}` });
  }

  private leaseEnd(ms: number): Date {
    return new Date(this.clock.now().getTime() + ms);
  }

  /** A run never fails because telling someone about it did. */
  private async emit(events: NewBusEvent[]): Promise<void> {
    try {
      await this.events.publish(events);
    } catch (error) {
      this.logger.warn(`Could not publish ${events.map((event) => event.type).join(', ')}: ${String(error)}`);
    }
  }
}

/** A `due_at` that means "go" rather than "too late". */
function firesWhenDue(interrupt: Interrupt): boolean {
  return interrupt.kind === 'timer';
}

function earliest(dates: (Date | null)[]): Date | null {
  const times = dates.filter((date): date is Date => date !== null).map((date) => date.getTime());
  return times.length === 0 ? null : new Date(Math.min(...times));
}

import { Inject, Injectable } from '@nestjs/common';
import { EVENT_PUBLISHER, type EventPublisher } from '../../event-bus/application/event-bus.js';
import type { RunPause } from '../domain/run.js';
import type { ResourcePayload } from './resource-admission.js';
import { cancelRequestedEvent } from './events.js';
import {
  CONTINUATION_SCHEDULER,
  HARNESS_STORE,
  RESOURCE_QUEUE_STORE,
  RUN_PAUSE_STORE,
  type ContinuationScheduler,
  type HarnessStore,
  type ResourceQueueStore,
  type RunPauseStore,
} from './ports.js';
import { sweepEach } from './sweeper.js';
import { ToolHandOuts } from './tool-hand-outs.js';

/** Cancel events go out this many to a publish. */
const EVENT_BATCH = 500;

/**
 * Pausing, resuming and cancelling everything in a target: a tenant
 * (`groupKey` null) or one run group in it, roots and children alike.
 *
 * A pause stops runs between steps. What is in flight finishes: a model
 * call, a tool call a worker already has. Paused runs take no capacity from
 * the drain and hand no tool calls to workers. Resolutions and deadlines carry
 * on landing; a human input whose deadline passes while paused has expired
 * when the run moves again.
 */
@Injectable()
export class RunControls {
  constructor(
    @Inject(HARNESS_STORE) private readonly store: HarnessStore,
    @Inject(RUN_PAUSE_STORE) private readonly pauses: RunPauseStore,
    @Inject(CONTINUATION_SCHEDULER) private readonly scheduler: ContinuationScheduler,
    @Inject(RESOURCE_QUEUE_STORE) private readonly queue: ResourceQueueStore,
    private readonly toolHandOuts: ToolHandOuts,
    @Inject(EVENT_PUBLISHER) private readonly events: EventPublisher,
  ) {}

  /** The target's own pause: a group's, without its tenant's. */
  async pauseOf(tenantId: string, groupKey: string | null): Promise<RunPause | null> {
    return (await this.pauses.list(tenantId)).find((pause) => pause.groupKey === groupKey) ?? null;
  }

  /** Runs see it on their next advance; nothing is woken to see it sooner. */
  async pause(tenantId: string, groupKey: string | null, reason: string | null): Promise<RunPause> {
    return this.pauses.pause(tenantId, groupKey, reason);
  }

  /**
   * Lifts the pause and puts back what it stopped: the parked steps in the
   * drain, the tool calls on their queues, and a wake for every run. False
   * when it was not paused. A group resumed under a paused tenant stays
   * paused by the tenant's pause.
   */
  async resume(tenantId: string, groupKey: string | null): Promise<boolean> {
    if (!(await this.pauses.resume(tenantId, groupKey))) return false;
    const target = { tenantId, ...(groupKey === null ? {} : { groupKey }) };

    const parked = await this.store.listOpenInterrupts({ ...target, kind: 'resource' });
    await this.queue.readmit?.(parked.map((interrupt) => interrupt.id));
    const keys = new Set(parked.map((interrupt) => (interrupt.payload as ResourcePayload).resourceKey));
    await sweepEach([...keys], (key) => this.scheduler.drain(key));

    const calls = await this.store.listOpenInterrupts({ ...target, kind: 'tool_call' });
    // Already stored: handed out only, keeping their place on the queue.
    await this.toolHandOuts.offer(calls, calls.map((call) => ({ id: call.id, leaseUntil: null })));

    // Due as well as woken, so a wake lost here is the sweeper's to deliver.
    const due = await this.store.markDueIn(tenantId, groupKey);
    await sweepEach(due, (runId) => this.scheduler.wake(runId));
    return true;
  }

  /**
   * `RunService.cancel` for every unfinished run in the target, in one write
   * rather than one per run. How many roots it asked.
   */
  async cancel(tenantId: string, groupKey: string | null, reason: string): Promise<number> {
    const asked = await this.store.requestCancelIn(tenantId, groupKey, reason);
    // Only a running run can have a step in flight to abort. The rest see the
    // cancel when woken, and finalising says `run.cancelled` to whoever watches.
    const running = asked.filter((run) => run.status === 'running');
    for (let start = 0; start < running.length; start += EVENT_BATCH) {
      await this.events.publish(running.slice(start, start + EVENT_BATCH).map(cancelRequestedEvent));
    }
    await sweepEach(asked, (run) => this.scheduler.wake(run.id));
    return asked.filter((run) => run.parentRunId === null).length;
  }
}

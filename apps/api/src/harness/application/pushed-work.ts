import { Inject, Injectable } from '@nestjs/common';
import type { WakeMessage } from '../domain/wake.js';
import { HARNESS_TIMING, Harness, type HarnessTiming } from './harness.js';
import { ResourceDrain } from './resource-drain.js';
import { Sweeper } from './sweeper.js';
import { WAKE_STORE, WakeDispatcher, type WakeStore } from './wake-dispatcher.js';

export interface InternalOptions {
  /** `JUNCTION_INTERNAL_TOKEN`. Without one the internal routes do not exist. */
  token: string | null;
  /** `JUNCTION_REQUEST_DEADLINE_MS`: how long the platform lets a request run, when the request does not say. */
  requestDeadlineMs: number | null;
  /** `JUNCTION_HOLD_WAITS_MS`: a run's next wake this close is waited for here rather than sent again. */
  holdWaitsMs: number;
}

export const INTERNAL_OPTIONS = Symbol('InternalOptions');

/**
 * The work a pushed wake asks for, the same whichever runtime sent it: an
 * advance of one run, a drain of one resource key, or a sweep.
 */
@Injectable()
export class PushedWork {
  constructor(
    private readonly harness: Harness,
    private readonly drains: ResourceDrain,
    private readonly sweeper: Sweeper,
    private readonly dispatcher: WakeDispatcher,
    @Inject(WAKE_STORE) private readonly wakes: WakeStore,
    @Inject(INTERNAL_OPTIONS) private readonly options: InternalOptions,
    @Inject(HARNESS_TIMING) private readonly timing: HarnessTiming,
  ) {}

  /**
   * An advance with no room for a step before its deadline. Refused rather
   * than taken: it would hand the run back with a wake at once, and the
   * sender would loop on it.
   */
  tooLate(message: WakeMessage, deadline: Date | null): boolean {
    return message.kind === 'advance' && deadline !== null && deadline.getTime() - Date.now() <= this.timing.advanceBudgetMs;
  }

  get advanceBudgetMs(): number {
    return this.timing.advanceBudgetMs;
  }

  async run(message: WakeMessage, deadline: Date | null): Promise<Record<string, unknown>> {
    switch (message.kind) {
      case 'advance':
        return { outcome: await this.advanceHolding(message.runId, deadline) };
      case 'drain':
        return { ...(await this.drains.drain(message.resourceKey)) };
      case 'sweep':
        return { swept: await this.sweeper.sweepIfMine(), delivered: await this.dispatcher.dispatchDue() };
    }
  }

  /**
   * Advances, and while the run's next wake is close (a backoff, a short
   * timer) and there is time, waits for it here and goes again, instead of
   * the platform starting the work over a moment later. The wake is leased
   * while waited for, so nothing else sends it.
   */
  private async advanceHolding(runId: string, deadline: Date | null): Promise<string> {
    let outcome = await this.harness.advance(runId, deadline ? { deadline } : {});
    const budget = this.timing.advanceBudgetMs;
    while (this.options.holdWaitsMs > 0 && outcome === 'advanced') {
      const next = await this.wakes.nextFor({ kind: 'advance', runId });
      if (!next) break;
      const wait = next.dueAt.getTime() - Date.now();
      if (wait > this.options.holdWaitsMs) break;
      if (deadline && deadline.getTime() - next.dueAt.getTime() < budget) break;
      if (!(await this.wakes.acquireLease(next.id, wait + 60_000))) break;
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      await this.wakes.sent(next.id);
      outcome = await this.harness.advance(runId, deadline ? { deadline } : {});
    }
    return outcome;
  }
}

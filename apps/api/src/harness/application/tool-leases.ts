import { Injectable } from '@nestjs/common';
import { observe } from '@junction/observability';
import { ToolLeasePolls } from './pull-tool-signal.js';
import { ToolHandOuts, type HandedOut, type LeaseRequest } from './tool-hand-outs.js';

/** A waiting lease looks again this often even without a signal, in case one was missed. */
const LOOK_EVERY_MS = 5_000;

/**
 * A worker's lease of queued tool calls, waiting for some when none is due.
 * The wait is woken by a call offered on one of its queues, by the soonest
 * call waiting for its time, or by the deadline; the worker hanging up
 * (`gone`) ends it with nothing, and what it had been given goes back.
 */
@Injectable()
export class ToolLeases {
  constructor(
    private readonly handOuts: ToolHandOuts,
    private readonly polls: ToolLeasePolls,
  ) {}

  async lease(request: LeaseRequest, waitMs: number, gone: AbortSignal): Promise<HandedOut[]> {
    const until = Date.now() + waitMs;
    let nextAt: Date | null = null;
    for (;;) {
      if (gone.aborted) return [];
      // Armed before the look, so a call offered in between still wakes it.
      // With calls waiting for their time, it wakes at the soonest of them.
      const lookIn = Math.min(LOOK_EVERY_MS, Math.max(0, until - Date.now()), nextAt ? Math.max(0, nextAt.getTime() - Date.now()) : Infinity);
      const wait = this.polls.arm(request.tenantId, request.queues, lookIn, gone);
      const due = await observe('tool_calls.lease_query', () => this.handOuts.leaseDue(request));
      nextAt = due.nextAt;
      if (gone.aborted) {
        wait.cancel();
        await this.handOuts.requeue(due.calls);
        return [];
      }
      if (due.calls.length > 0 || Date.now() >= until) {
        wait.cancel();
        return due.calls;
      }
      if (nextAt && nextAt.getTime() - Date.now() < lookIn) {
        // This look learned of a call due sooner than the wait was armed for:
        // armed again for then, still woken by a call offered meanwhile.
        wait.cancel();
        await this.polls.arm(request.tenantId, request.queues, Math.max(0, Math.min(nextAt.getTime(), until) - Date.now()), gone).ready;
        continue;
      }
      await wait.ready;
    }
  }
}

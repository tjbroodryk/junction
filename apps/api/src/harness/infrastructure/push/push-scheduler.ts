import { Logger } from '@nestjs/common';
import type { ContinuationScheduler, WakeOptions } from '../../application/ports.js';
import { describe, type WakeSender, type WakeStore } from '../../application/wake-dispatcher.js';
import type { WakeTarget } from '../../domain/wake.js';

/** How long the scheduling pod holds a wake it is sending itself. */
const SEND_LEASE_MS = 60_000;

/**
 * Wakes pushed to a pod over whatever the runtime offers
 * (`JUNCTION_SCHEDULER=push`). The same few lines on every platform; what
 * differs is the `WakeSender`.
 *
 * Every wake is written to the outbox first, so none is lost to a pod
 * that dies before sending it. Then, if the sender can take it now (it is
 * due and the sender queues, or the sender holds delays itself), it goes at
 * once and the row is deleted when accepted. Otherwise it waits in the table
 * for whatever dispatches there: the always-on dispatcher, a request passing
 * by, the sweep.
 *
 * A delayed wake with a dedupe key is written once however many processes
 * schedule it. An immediate one never is: the second may carry the state
 * change the first raced ahead of.
 */
export class PushScheduler implements ContinuationScheduler {
  private readonly logger = new Logger(PushScheduler.name);

  constructor(
    private readonly store: WakeStore,
    private readonly sender: WakeSender,
  ) {}

  async wake(runId: string, options: WakeOptions = {}): Promise<void> {
    await this.schedule({ kind: 'advance', runId }, options);
  }

  async drain(resourceKey: string, options: WakeOptions = {}): Promise<void> {
    await this.schedule({ kind: 'drain', resourceKey }, options);
  }

  private async schedule(target: WakeTarget, options: WakeOptions): Promise<void> {
    const delayMs = Math.max(0, options.delayMs ?? 0);
    const wake = await this.store.add({
      target,
      dueAt: new Date(Date.now() + delayMs),
      dedupeKey: delayMs > 0 ? (options.dedupeKey ?? null) : null,
    });
    if (!wake) return;
    const now = delayMs === 0 ? this.sender.queues : this.sender.holdsDelays;
    if (!now || !(await this.store.acquireLease(wake.id, SEND_LEASE_MS))) return;
    try {
      await this.sender.send({ ...wake, attempts: wake.attempts + 1 });
      await this.store.sent(wake.id);
    } catch (error) {
      // Left in the outbox, due as it was: a dispatcher or the sweep sends it.
      this.logger.warn(`could not send ${describe(wake)} now, leaving it to be dispatched: ${String(error)}`);
      await this.store.release(wake.id, wake.dueAt).catch(() => undefined);
    }
  }
}

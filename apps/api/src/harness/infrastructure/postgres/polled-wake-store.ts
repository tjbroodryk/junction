import type { Database } from '../../../database/database.module.js';
import type { ScheduledWake } from '../../application/wake-dispatcher.js';
import { PostgresWakeStore } from './postgres-wake-store.js';

export interface WakePolling {
  /** How soon a dispatcher looks again after a look that found wakes. */
  minPollMs: number;
  /** How far its looks back off while it finds none. */
  maxPollMs: number;
}

/**
 * The wake outbox with no LISTEN, for a database reached through a
 * transaction-mode pooler. A dispatcher's wait ends on a wake added on this
 * pod at once and otherwise after a poll interval: `minPollMs` after a look
 * that found wakes, doubling to `maxPollMs` while it finds none. A wake
 * added on another pod is taken within `maxPollMs`, at worst, and each look
 * is the `takeDue` and `nextDue` the dispatcher makes anyway.
 */
export class PolledWakeStore extends PostgresWakeStore {
  private readonly local = new Set<() => void>();
  private delayMs: number;

  constructor(
    db: Database,
    private readonly polling: WakePolling,
  ) {
    // No connection of its own: there is nothing to LISTEN with.
    super(db, '');
    this.delayMs = polling.minPollMs;
  }

  override async takeDue(now: Date, limit: number, leaseMs: number): Promise<ScheduledWake[]> {
    const due = await super.takeDue(now, limit, leaseMs);
    this.delayMs = due.length > 0 ? this.polling.minPollMs : Math.min(this.delayMs * 2, this.polling.maxPollMs);
    return due;
  }

  override async waitForChange(ms: number, signal?: AbortSignal): Promise<void> {
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.local.delete(done);
        signal?.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, Math.min(ms, this.delayMs));
      this.local.add(done);
      signal?.addEventListener('abort', done, { once: true });
    });
  }

  /** This pod's dispatcher, now; the others find it on their next poll. */
  protected override async announce(): Promise<void> {
    this.delayMs = this.polling.minPollMs;
    for (const wake of [...this.local]) {
      wake();
    }
  }
}

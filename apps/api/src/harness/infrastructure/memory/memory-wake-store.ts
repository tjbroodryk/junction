import type { ScheduledWake, WakeStore } from '../../application/wake-dispatcher.js';
import type { WakeTarget } from '../../domain/wake.js';

/** The wake outbox without a database, for tests. Same leases and dedupe as the Postgres one. */
export class MemoryWakeStore implements WakeStore {
  readonly wakes = new Map<string, ScheduledWake & { leaseUntil: number | null }>();
  private nextId = 1;
  private readonly waiting = new Set<() => void>();

  async add(wake: { target: WakeTarget; dueAt: Date; dedupeKey: string | null }): Promise<ScheduledWake | null> {
    if (wake.dedupeKey && [...this.wakes.values()].some((existing) => existing.dedupeKey === wake.dedupeKey)) return null;
    const stored = { id: String(this.nextId++), ...wake, attempts: 0, leaseUntil: null };
    this.wakes.set(stored.id, stored);
    for (const done of [...this.waiting]) done();
    return { ...stored };
  }

  async acquireLease(id: string, leaseMs: number): Promise<boolean> {
    const wake = this.wakes.get(id);
    if (!wake || (wake.leaseUntil !== null && wake.leaseUntil > Date.now())) return false;
    wake.leaseUntil = Date.now() + leaseMs;
    wake.attempts += 1;
    return true;
  }

  async takeDue(now: Date, limit: number, leaseMs: number): Promise<ScheduledWake[]> {
    const due = [...this.wakes.values()]
      .filter((wake) => wake.dueAt.getTime() <= now.getTime() && (wake.leaseUntil === null || wake.leaseUntil < Date.now()))
      .sort((a, b) => a.dueAt.getTime() - b.dueAt.getTime())
      .slice(0, limit);
    for (const wake of due) {
      wake.leaseUntil = Date.now() + leaseMs;
      wake.attempts += 1;
    }
    return due.map((wake) => ({ ...wake }));
  }

  async sent(id: string): Promise<void> {
    this.wakes.delete(id);
  }

  async release(id: string, dueAt: Date): Promise<void> {
    const wake = this.wakes.get(id);
    if (wake) Object.assign(wake, { leaseUntil: null, dueAt });
  }

  async nextDue(): Promise<Date | null> {
    const open = [...this.wakes.values()].filter((wake) => wake.leaseUntil === null || wake.leaseUntil < Date.now());
    return open.length > 0 ? new Date(Math.min(...open.map((wake) => wake.dueAt.getTime()))) : null;
  }

  async nextFor(target: WakeTarget): Promise<ScheduledWake | null> {
    const mine = [...this.wakes.values()]
      .filter((wake) => wake.target.kind === target.kind && JSON.stringify(wake.target) === JSON.stringify(target))
      .sort((a, b) => a.dueAt.getTime() - b.dueAt.getTime());
    return mine[0] ? { ...mine[0] } : null;
  }

  async waitForChange(ms: number, signal?: AbortSignal): Promise<void> {
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.waiting.delete(done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.waiting.add(done);
      signal?.addEventListener('abort', done, { once: true });
    });
  }
}

import { ownerKind } from '../../../limits/domain/resource-key.js';
import type { ResourceQueueStore, WaiterWindow } from '../../application/ports.js';
import type { ResourcePayload } from '../../application/resource-admission.js';
import { compareWithinTenant, type QueueTags, type Share, type Waiter } from '../../domain/fair-queue.js';
import type { Interrupt } from '../../domain/interrupt.js';
import type { MemoryHarnessStore } from './memory-harness-store.js';

interface QueueRow {
  virtualTime: number;
  shares: Map<string, Share>;
  nextDrainAt: Date | null;
  leasedBy: string | null;
  leaseUntil: Date | null;
  drainRequested: boolean;
}

/** The queue tables over the memory store's interrupts, with the Postgres store's semantics. */
export class MemoryResourceQueueStore implements ResourceQueueStore {
  readonly queues = new Map<string, QueueRow>();
  private readonly firstGranted = new Map<string, Date>();

  constructor(private readonly store: MemoryHarnessStore) {}

  // The waiters are read off the store's interrupts, as Postgres reads them.
  async addWaiter(): Promise<void> {}
  async removeWaiters(): Promise<void> {}
  async moveWaiter(): Promise<void> {}

  async enqueue(resourceKey: string, drainAt: Date | null, now: Date): Promise<void> {
    const row = this.row(resourceKey);
    if (drainAt && (!row.nextDrainAt || drainAt < row.nextDrainAt)) row.nextDrainAt = drainAt;
    if (row.leaseUntil && row.leaseUntil > now) row.drainRequested = true;
  }

  async nudge(resourceKey: string, now: Date): Promise<void> {
    await this.enqueue(resourceKey, null, now);
  }

  async acquireDrainLease(resourceKey: string, leasedBy: string, now: Date, leaseUntil: Date): Promise<QueueTags | null> {
    const row = this.row(resourceKey);
    if (row.leaseUntil && row.leaseUntil > now && row.leasedBy !== leasedBy) {
      row.drainRequested = true;
      return null;
    }
    row.leasedBy = leasedBy;
    row.leaseUntil = leaseUntil;
    row.drainRequested = false;
    return { virtualTime: row.virtualTime, shares: new Map([...row.shares].map(([tenant, share]) => [tenant, { ...share }])) };
  }

  async renew(resourceKey: string, leasedBy: string, leaseUntil: Date): Promise<boolean> {
    const row = this.row(resourceKey);
    if (row.leasedBy !== leasedBy) return false;
    row.leaseUntil = leaseUntil;
    return true;
  }

  async release(resourceKey: string, leasedBy: string, tags: QueueTags, nextDrainAt: Date | null): Promise<{ drainRequested: boolean }> {
    const row = this.row(resourceKey);
    if (row.leasedBy !== leasedBy) return { drainRequested: false };
    row.virtualTime = tags.virtualTime;
    row.shares = new Map(tags.shares);
    row.nextDrainAt = nextDrainAt;
    row.leasedBy = null;
    row.leaseUntil = null;
    const drainRequested = row.drainRequested;
    row.drainRequested = false;
    return { drainRequested };
  }

  async waiters(resourceKey: string, limits: WaiterWindow): Promise<Waiter[]> {
    const parked = this.parked()
      .filter((interrupt) => interrupt.payload.resourceKey === resourceKey)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .map((interrupt) => this.waiterOf(interrupt));
    const byTenant = new Map<string, Waiter[]>();
    for (const waiter of parked) byTenant.set(waiter.tenantId, [...(byTenant.get(waiter.tenantId) ?? []), waiter]);
    const shares = this.queues.get(resourceKey)?.shares;
    const finishTag = (tenantId: string) => shares?.get(tenantId)?.finishTag ?? 0;
    const window = [...byTenant.values()]
      .flatMap((waiters) =>
        waiters
          .sort(compareWithinTenant)
          .slice(0, limits.perTenant)
          .map((waiter, rank) => ({ waiter, rank })),
      )
      .sort(
        (a, b) =>
          a.rank - b.rank ||
          finishTag(a.waiter.tenantId) - finishTag(b.waiter.tenantId) ||
          a.waiter.tenantId.localeCompare(b.waiter.tenantId),
      )
      .slice(0, limits.total)
      .map(({ waiter }) => waiter);
    // Back in park order: the sim parks many at one instant, and `fifo` breaks those ties by position.
    const kept = new Set(window);
    return parked.filter((waiter) => kept.has(waiter));
  }

  async keysWithWaiters(keys: readonly string[]): Promise<string[]> {
    const parked = new Set(this.parked().map((interrupt) => interrupt.payload.resourceKey));
    return keys.filter((key) => parked.has(key));
  }

  async dueDrains(now: Date, limit: number): Promise<string[]> {
    const parked = new Set(this.parked().map((interrupt) => interrupt.payload.resourceKey));
    return [...this.queues]
      .filter(([key, row]) => {
        if (row.leaseUntil && row.leaseUntil > now) return false;
        if (row.nextDrainAt) return row.nextDrainAt <= now;
        return parked.has(key);
      })
      .slice(0, limit)
      .map(([key]) => key);
  }

  async markGranted(rootRunIds: readonly string[], at: Date): Promise<void> {
    for (const rootRunId of rootRunIds) if (!this.firstGranted.has(rootRunId)) this.firstGranted.set(rootRunId, at);
  }

  /** Keeps every key: nothing here outlives the pod, and a test's weights stay where it put them. */
  async pruneIdle(): Promise<number> {
    return 0;
  }

  async depth(): Promise<{ tenant: number; platform: number }> {
    const depth = { tenant: 0, platform: 0 };
    for (const interrupt of this.parked()) depth[ownerKind(String(interrupt.payload.resourceKey))] += 1;
    return depth;
  }

  /** Test hook: a tenant's weight on a key. */
  setWeight(resourceKey: string, tenantId: string, weight: number): void {
    const row = this.row(resourceKey);
    row.shares.set(tenantId, { finishTag: row.shares.get(tenantId)?.finishTag ?? 0, weight });
  }

  private parked(): Interrupt[] {
    return [...this.store.interrupts.values()].filter((interrupt) => interrupt.kind === 'resource' && interrupt.status === 'open');
  }

  private waiterOf(interrupt: Interrupt): Waiter {
    const run = this.store.runs.get(interrupt.runId);
    const root = this.store.runs.get(interrupt.rootRunId);
    const frame = interrupt.frameId ? this.store.frames.get(interrupt.frameId) : undefined;
    return {
      interruptId: interrupt.id,
      runId: interrupt.runId,
      rootRunId: interrupt.rootRunId,
      tenantId: interrupt.tenantId,
      frameId: interrupt.frameId ?? '',
      claims: (interrupt.payload as ResourcePayload).claims ?? [],
      priority: run?.priority ?? 0,
      rootFirstGrantedAt: this.firstGranted.get(interrupt.rootRunId) ?? null,
      rootCreatedAt: root?.createdAt ?? interrupt.createdAt,
      parkedAt: interrupt.createdAt,
      frame: frame ? { kind: frame.kind, attempt: frame.attempt, status: frame.status } : null,
      cancelRequested: run?.cancelRequestedAt != null,
    };
  }

  private row(resourceKey: string): QueueRow {
    let row = this.queues.get(resourceKey);
    if (!row) {
      row = { virtualTime: 0, shares: new Map(), nextDrainAt: null, leasedBy: null, leaseUntil: null, drainRequested: false };
      this.queues.set(resourceKey, row);
    }
    return row;
  }
}

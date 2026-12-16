import type { ResourceClaim } from './resources.js';

/**
 * A step parked on a key: its open `resource` interrupt, plus what the order
 * needs to know about its run and root.
 */
export interface Waiter {
  interruptId: string;
  runId: string;
  rootRunId: string;
  tenantId: string;
  frameId: string;
  claims: ResourceClaim[];
  /** The run's. */
  priority: number;
  /** Null for a root that has never been granted anything: a run not yet started. */
  rootFirstGrantedAt: Date | null;
  rootCreatedAt: Date;
  parkedAt: Date;
  /**
   * The parked frame as it stands, read with the waiter so the drain decides
   * without a lookup per waiter. Null when the frame is gone.
   */
  frame: { kind: string; attempt: number; status: string } | null;
  /** The run was asked to stop while parked: finalising it closes the interrupt. */
  cancelRequested: boolean;
}

export interface Share {
  finishTag: number;
  weight: number;
}

/** A key's fair-queuing state. Read when a drain takes the queue, written back when it lets go. */
export interface QueueTags {
  virtualTime: number;
  shares: Map<string, Share>;
}

/** `fifo` exists so the simulation can show what the fair order buys. */
export type DrainOrder = 'fair' | 'fifo';

/**
 * Within a tenant: the higher priority first, then roots already under way
 * (earliest first grant), then roots not started (oldest). Finishing what is
 * started is what makes a backfill produce results as it goes rather than a
 * thousand runs each one step in.
 */
export function compareWithinTenant(a: Waiter, b: Waiter): number {
  if (a.priority !== b.priority) return b.priority - a.priority;
  const aStarted = a.rootFirstGrantedAt?.getTime() ?? null;
  const bStarted = b.rootFirstGrantedAt?.getTime() ?? null;
  if (aStarted !== null && bStarted !== null && aStarted !== bStarted) return aStarted - bStarted;
  if ((aStarted === null) !== (bStarted === null)) return aStarted !== null ? -1 : 1;
  const byRoot = a.rootCreatedAt.getTime() - b.rootCreatedAt.getTime();
  if (byRoot !== 0) return byRoot;
  return a.parkedAt.getTime() - b.parkedAt.getTime();
}

/**
 * What a grant costs a tenant on this key, in the key's own unit, so a
 * tenant sending large prompts gets equal tokens rather than equal requests.
 * Floored at one so a report-only claim still moves the tag; at zero a
 * tenant could be served forever without its turn passing.
 */
export function costOn(waiter: Waiter, resourceKey: string): number {
  const claim = waiter.claims.find((entry) => entry.key === resourceKey);
  return Math.max(claim?.estimate ?? 0, 1);
}

/**
 * Start-time fair queuing across tenants.
 *
 * Each tenant has a finish tag F; the pool has a virtual time V. A tenant's
 * next start tag is max(V, F), the lowest goes next, and a grant sets
 * F = S + cost / weight and V = S. The clamp to V is what stops an idle
 * tenant banking credit, and what puts a newly arrived one at the front
 * rather than behind another tenant's backlog. Any two backlogged tenants
 * stay within one request's cost / weight of each other.
 */
export class FairQueue {
  constructor(
    readonly tags: QueueTags,
    private readonly order: DrainOrder = 'fair',
  ) {}

  /** The waiter to try next, skipping tenants already passed over this pass. */
  pick(waiters: readonly Waiter[], skip: ReadonlySet<string>): { waiter: Waiter; start: number } | null {
    const candidates = waiters.filter((waiter) => !skip.has(waiter.tenantId));
    if (candidates.length === 0) return null;
    if (this.order === 'fifo') {
      const first = candidates.reduce((best, waiter) => (waiter.parkedAt < best.parkedAt ? waiter : best));
      return { waiter: first, start: this.tags.virtualTime };
    }

    const bestByTenant = new Map<string, Waiter>();
    for (const waiter of candidates) {
      const best = bestByTenant.get(waiter.tenantId);
      if (!best || compareWithinTenant(waiter, best) < 0) bestByTenant.set(waiter.tenantId, waiter);
    }

    let chosen: { waiter: Waiter; start: number } | null = null;
    for (const [tenantId, waiter] of bestByTenant) {
      const start = Math.max(this.tags.virtualTime, this.shareOf(tenantId).finishTag);
      if (
        !chosen ||
        start < chosen.start ||
        (start === chosen.start && waiter.parkedAt.getTime() < chosen.waiter.parkedAt.getTime())
      ) {
        chosen = { waiter, start };
      }
    }
    return chosen;
  }

  /** Where the tenant's next grant would start, as `pick` reckons it. */
  startOf(tenantId: string): number {
    if (this.order === 'fifo') return this.tags.virtualTime;
    return Math.max(this.tags.virtualTime, this.shareOf(tenantId).finishTag);
  }

  /** A copy to try picks on without moving this queue's tags. */
  trial(): FairQueue {
    return new FairQueue({ virtualTime: this.tags.virtualTime, shares: new Map(this.tags.shares) }, this.order);
  }

  grant(tenantId: string, start: number, cost: number): void {
    const share = this.shareOf(tenantId);
    this.tags.shares.set(tenantId, { ...share, finishTag: start + cost / share.weight });
    this.tags.virtualTime = start;
  }

  private shareOf(tenantId: string): Share {
    return this.tags.shares.get(tenantId) ?? { finishTag: 0, weight: 1 };
  }
}

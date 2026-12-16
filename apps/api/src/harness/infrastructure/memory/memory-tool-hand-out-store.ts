import type { LeaseOrder, HandOutEntry, HandedOut, ToolHandOutStore } from '../../application/tool-hand-outs.js';
import type { Interrupt } from '../../domain/interrupt.js';
import type { MemoryHarnessStore } from './memory-harness-store.js';

interface Row extends HandOutEntry {
  state: 'ready' | 'leased';
  handouts: number;
  readyAt: number;
  /** Not handed out before this (epoch ms): a call leased before its time and deferred. */
  notBefore: number;
  priority: number;
  leaseUntil: Date | null;
}

/** `ToolHandOutStore` beside the memory harness store's interrupts. */
export class MemoryToolHandOutStore implements ToolHandOutStore {
  private readonly rows = new Map<string, Row>();
  private seq = 0;

  constructor(private readonly store: MemoryHarnessStore) {}

  async offer(entries: readonly HandOutEntry[]): Promise<void> {
    for (const entry of entries) {
      const handouts = this.rows.get(entry.interruptId)?.handouts ?? 0;
      const interrupt = this.store.interrupts.get(entry.interruptId);
      const priority = (interrupt && this.store.runs.get(interrupt.runId)?.priority) ?? 0;
      // A counter rather than the clock: a test's clock may not move between offers.
      this.seq += 1;
      this.rows.set(entry.interruptId, { ...entry, state: 'ready', handouts, readyAt: this.seq, notBefore: 0, priority, leaseUntil: null });
    }
  }

  async lease(request: { tenantId: string | null; queues: readonly string[]; tools: readonly string[] | null; max: number; leaseUntil: Date; now: Date; order: LeaseOrder }): Promise<HandedOut[]> {
    const listed = (row: Row) => (request.order === 'listed' ? request.queues.indexOf(row.queue) : 0);
    const ready = [...this.rows.values()]
      .filter((row) => row.state === 'ready' && (request.tenantId === null || row.tenantId === request.tenantId) && request.queues.includes(row.queue))
      .filter((row) => row.notBefore <= request.now.getTime())
      .filter((row) => !request.tools || request.tools.length === 0 || request.tools.includes(row.toolName))
      // As Postgres: a deferred call's `handout_ready_at` is its new time.
      .sort((a, b) => listed(a) - listed(b) || b.priority - a.priority || a.notBefore - b.notBefore || a.readyAt - b.readyAt);
    return this.handOutRows(ready, request.max, request.leaseUntil);
  }

  async handOut(interruptIds: readonly string[], leaseUntil: Date): Promise<HandedOut[]> {
    const ready = interruptIds.flatMap((id) => {
      const row = this.rows.get(id);
      return row?.state === 'ready' ? [row] : [];
    });
    return this.handOutRows(ready, ready.length, leaseUntil);
  }

  async renew(tenantId: string, interruptId: string, leaseUntil: Date): Promise<boolean> {
    const row = this.rows.get(interruptId);
    if (row?.state !== 'leased' || row.tenantId !== tenantId || !this.runnable(interruptId)) return false;
    row.leaseUntil = leaseUntil;
    return true;
  }

  async resolved(interruptIds: readonly string[]): Promise<void> {
    for (const id of interruptIds) this.rows.delete(id);
  }

  async withdraw(interruptIds: readonly string[]): Promise<string[]> {
    const taken: string[] = [];
    for (const id of interruptIds) {
      if (this.rows.get(id)?.state !== 'ready') continue;
      this.rows.delete(id);
      taken.push(id);
    }
    return taken;
  }

  async requeue(interruptIds: readonly string[]): Promise<void> {
    for (const id of interruptIds) {
      const row = this.rows.get(id);
      if (row?.state === 'leased') Object.assign(row, { state: 'ready', leaseUntil: null, handouts: Math.max(row.handouts - 1, 0) });
    }
  }

  async defer(entries: readonly { interruptId: string; readyAt: Date }[]): Promise<void> {
    for (const { interruptId, readyAt } of entries) {
      const row = this.rows.get(interruptId);
      if (row?.state === 'leased') Object.assign(row, { state: 'ready', leaseUntil: null, handouts: Math.max(row.handouts - 1, 0), notBefore: readyAt.getTime() });
    }
  }

  async takeLapsed(now: Date, limit: number): Promise<HandOutEntry[]> {
    for (const id of this.rows.keys()) {
      if (this.store.interrupts.get(id)?.status !== 'open') this.rows.delete(id);
    }
    const lapsed = [...this.rows.values()]
      .filter((row) => row.state === 'leased' && row.leaseUntil !== null && row.leaseUntil <= now && this.runnable(row.interruptId))
      .slice(0, limit);
    for (const row of lapsed) {
      this.seq += 1;
      Object.assign(row, { state: 'ready', readyAt: this.seq, leaseUntil: null });
    }
    return lapsed.map(({ interruptId, tenantId, queue, toolName }) => ({ interruptId, tenantId, queue, toolName }));
  }

  /** Test hook: where a call stands. */
  get(interruptId: string): { state: 'ready' | 'leased'; handouts: number; leaseUntil: Date | null } | null {
    const row = this.rows.get(interruptId);
    return row ? { state: row.state, handouts: row.handouts, leaseUntil: row.leaseUntil } : null;
  }

  private handOutRows(rows: readonly Row[], max: number, leaseUntil: Date): HandedOut[] {
    const out: HandedOut[] = [];
    for (const row of rows) {
      if (out.length >= max) break;
      const interrupt = this.runnable(row.interruptId);
      if (!interrupt) continue;
      Object.assign(row, { state: 'leased', handouts: row.handouts + 1, leaseUntil });
      out.push({ interrupt: { ...interrupt }, queue: row.queue, handout: row.handouts, leaseUntil });
    }
    return out;
  }

  private runnable(interruptId: string): Interrupt | null {
    const interrupt = this.store.interrupts.get(interruptId);
    if (interrupt?.status !== 'open') return null;
    if (interrupt.payload.awaitingApproval === true || interrupt.payload.awaitingRetry === true) return null;
    return interrupt;
  }
}

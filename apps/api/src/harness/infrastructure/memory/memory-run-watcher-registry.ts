import type { RunWatcherRegistry } from '../../application/ports.js';

export class MemoryRunWatcherRegistry implements RunWatcherRegistry {
  /** run id → pod id → expires at (ms). */
  private readonly entries = new Map<string, Map<string, number>>();

  constructor(private readonly now: () => number = Date.now) {}

  async heartbeat(podId: string, runIds: string[], ttlMs: number): Promise<void> {
    for (const runId of runIds) {
      const pods = this.entries.get(runId) ?? new Map<string, number>();
      pods.set(podId, this.now() + ttlMs);
      this.entries.set(runId, pods);
    }
  }

  async release(podId: string, runIds: string[]): Promise<void> {
    for (const runId of runIds) {
      const pods = this.entries.get(runId);
      pods?.delete(podId);
      if (pods?.size === 0) this.entries.delete(runId);
    }
  }

  async watchersElsewhere(podId: string, runIds: string[]): Promise<string[]> {
    const now = this.now();
    const pods = new Set<string>();
    for (const runId of runIds) {
      for (const [pod, until] of this.entries.get(runId) ?? []) if (pod !== podId && until > now) pods.add(pod);
    }
    return [...pods];
  }

  async prune(): Promise<number> {
    const now = this.now();
    let pruned = 0;
    for (const [runId, pods] of this.entries) {
      for (const [pod, until] of pods) {
        if (until > now) continue;
        pods.delete(pod);
        pruned++;
      }
      if (pods.size === 0) this.entries.delete(runId);
    }
    return pruned;
  }
}

import type { WakeDedupe } from '../../application/ports.js';

export class MemoryWakeDedupe implements WakeDedupe {
  private readonly keys = new Map<string, Date>();

  async take(key: string, dueAt: Date): Promise<boolean> {
    if (this.keys.has(key)) return false;
    this.keys.set(key, dueAt);
    return true;
  }

  async release(key: string): Promise<void> {
    this.keys.delete(key);
  }

  async prune(before: Date): Promise<number> {
    let pruned = 0;
    for (const [key, dueAt] of this.keys) {
      if (dueAt < before) {
        this.keys.delete(key);
        pruned += 1;
      }
    }
    return pruned;
  }
}

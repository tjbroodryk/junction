import type { LlmCache } from '../../application/ports.js';
import type { CachedTurn } from '../../domain/llm-cache.js';

export class MemoryLlmCache implements LlmCache {
  readonly entries = new Map<string, { turn: CachedTurn; expiresAt: Date }>();

  async get(tenantId: string, key: string, now: Date): Promise<CachedTurn | null> {
    const entry = this.entries.get(`${tenantId}/${key}`);
    return entry && entry.expiresAt > now ? entry.turn : null;
  }

  async put(tenantId: string, key: string, turn: CachedTurn, expiresAt: Date): Promise<void> {
    this.entries.set(`${tenantId}/${key}`, { turn, expiresAt });
  }

  async prune(now: Date, limit: number): Promise<number> {
    let pruned = 0;
    for (const [key, entry] of this.entries) {
      if (pruned >= limit) break;
      if (entry.expiresAt <= now) {
        this.entries.delete(key);
        pruned += 1;
      }
    }
    return pruned;
  }
}

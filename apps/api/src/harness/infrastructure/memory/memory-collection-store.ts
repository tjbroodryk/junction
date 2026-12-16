import type { CollectionDefinition } from '@junction/shared/v1';
import type { Clock } from '../../../kernel/index.js';
import type { CollectionStore, TakenItem } from '../../application/collections.js';

/** Collections in memory, for the suite and `junction sim`. */
export class MemoryCollectionStore implements CollectionStore {
  private readonly collections = new Map<string, { definition: CollectionDefinition; nextFlushAt: Date | null }>();
  private readonly items: { id: number; tenantId: string; collection: string; item: unknown; runId: string; nodePath: string; flushId: string | null; appendedAt: Date }[] = [];
  private nextId = 1;

  constructor(private readonly clock: Clock = { now: () => new Date() }) {}

  async put(tenantId: string, name: string, definition: CollectionDefinition, nextFlushAt: Date | null): Promise<void> {
    this.collections.set(`${tenantId}/${name}`, { definition, nextFlushAt });
  }

  async get(tenantId: string, name: string) {
    return this.collections.get(`${tenantId}/${name}`) ?? null;
  }

  async append(input: { tenantId: string; collection: string; item: unknown; runId: string; nodePath: string }): Promise<number> {
    const exists = this.items.some((row) => row.tenantId === input.tenantId && row.collection === input.collection && row.runId === input.runId && row.nodePath === input.nodePath);
    if (!exists) this.items.push({ id: this.nextId++, ...input, flushId: null, appendedAt: this.clock.now() });
    return this.pending(input.tenantId, input.collection);
  }

  async pending(tenantId: string, name: string): Promise<number> {
    return this.items.filter((row) => row.tenantId === tenantId && row.collection === name && row.flushId === null).length;
  }

  async take(tenantId: string, name: string, flushId: string, exactly?: number): Promise<TakenItem[]> {
    const waiting = this.items.filter((row) => row.tenantId === tenantId && row.collection === name && row.flushId === null);
    if (exactly !== undefined && waiting.length < exactly) return [];
    const taken = exactly === undefined ? waiting : waiting.slice(0, exactly);
    for (const row of taken) row.flushId = flushId;
    return taken.map((row) => ({ item: row.item, appendedAt: row.appendedAt }));
  }

  async release(flushId: string): Promise<void> {
    for (const row of this.items) if (row.flushId === flushId) row.flushId = null;
  }

  async due(now: Date, limit: number): Promise<{ tenantId: string; name: string }[]> {
    return [...this.collections.entries()]
      .filter(([, value]) => value.nextFlushAt !== null && value.nextFlushAt.getTime() <= now.getTime())
      .slice(0, limit)
      .map(([key]) => ({ tenantId: key.slice(0, key.indexOf('/')), name: key.slice(key.indexOf('/') + 1) }));
  }

  async setNextFlush(tenantId: string, name: string, at: Date | null): Promise<void> {
    const found = this.collections.get(`${tenantId}/${name}`);
    if (found) found.nextFlushAt = at;
  }
}

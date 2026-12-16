import { Inject, Injectable } from '@nestjs/common';
import type { CollectionDefinition } from '@junction/shared/v1';
import { and, asc, count, eq, isNotNull, isNull, lte, sql } from 'drizzle-orm';
import { UNIT_OF_WORK, type UnitOfWork } from '../../../database/unit-of-work.js';
import type { CollectionStore, TakenItem } from '../../application/collections.js';
import { collection, collectionItem } from './schema.js';

/** The `collection` and `collection_item` tables. */
@Injectable()
export class PostgresCollectionStore implements CollectionStore {
  constructor(@Inject(UNIT_OF_WORK) private readonly uow: UnitOfWork) {}

  async put(tenantId: string, name: string, definition: CollectionDefinition, nextFlushAt: Date | null): Promise<void> {
    await this.uow.queryable
      .insert(collection)
      .values({ tenantId, name, definition, nextFlushAt })
      .onConflictDoUpdate({ target: [collection.tenantId, collection.name], set: { definition, nextFlushAt, updatedAt: sql`now()` } });
  }

  async get(tenantId: string, name: string): Promise<{ definition: CollectionDefinition; nextFlushAt: Date | null } | null> {
    const [row] = await this.uow.queryable
      .select({ definition: collection.definition, nextFlushAt: collection.nextFlushAt })
      .from(collection)
      .where(and(eq(collection.tenantId, tenantId), eq(collection.name, name)))
      .limit(1);
    return row ? { definition: row.definition as CollectionDefinition, nextFlushAt: row.nextFlushAt } : null;
  }

  async append(input: { tenantId: string; collection: string; item: unknown; runId: string; nodePath: string }): Promise<number> {
    await this.uow.queryable
      .insert(collectionItem)
      .values({ tenantId: input.tenantId, collection: input.collection, item: input.item ?? null, runId: input.runId, nodePath: input.nodePath })
      .onConflictDoNothing();
    return this.pending(input.tenantId, input.collection);
  }

  async pending(tenantId: string, name: string): Promise<number> {
    const [row] = await this.uow.queryable
      .select({ waiting: count() })
      .from(collectionItem)
      .where(and(eq(collectionItem.tenantId, tenantId), eq(collectionItem.collection, name), isNull(collectionItem.flushId)));
    return Number(row?.waiting ?? 0);
  }

  /**
   * One statement: rows another flush has locked are skipped, so racing
   * flushes never share an item. With `exactly`, a batch short of it (another
   * flush holds some of the rows) takes nothing.
   */
  async take(tenantId: string, name: string, flushId: string, exactly?: number): Promise<TakenItem[]> {
    const result = await this.uow.queryable.execute<{ id: string; item: unknown; created_at: string | Date }>(sql`
WITH picked AS MATERIALIZED (
  SELECT id FROM collection_item
  WHERE tenant_id = ${tenantId} AND collection = ${name} AND flush_id IS NULL
  ORDER BY id
  ${exactly === undefined ? sql`` : sql`LIMIT ${exactly}`}
  FOR UPDATE SKIP LOCKED
)
UPDATE collection_item c SET flush_id = ${flushId}, flushed_at = now()
FROM picked WHERE c.id = picked.id
  ${exactly === undefined ? sql`` : sql`AND (SELECT count(*) FROM picked) = ${exactly}`}
RETURNING c.id, c.item, c.created_at
`);
    return [...result.rows]
      .sort((a, b) => Number(a.id) - Number(b.id))
      .map((row) => ({ item: row.item, appendedAt: new Date(row.created_at) }));
  }

  async release(flushId: string): Promise<void> {
    await this.uow.queryable.update(collectionItem).set({ flushId: null, flushedAt: null }).where(eq(collectionItem.flushId, flushId));
  }

  async due(now: Date, limit: number): Promise<{ tenantId: string; name: string }[]> {
    return this.uow.queryable
      .select({ tenantId: collection.tenantId, name: collection.name })
      .from(collection)
      .where(and(isNotNull(collection.nextFlushAt), lte(collection.nextFlushAt, now)))
      .orderBy(asc(collection.nextFlushAt))
      .limit(limit);
  }

  async setNextFlush(tenantId: string, name: string, at: Date | null): Promise<void> {
    await this.uow.queryable
      .update(collection)
      .set({ nextFlushAt: at, updatedAt: sql`now()` })
      .where(and(eq(collection.tenantId, tenantId), eq(collection.name, name)));
  }
}

import { Inject, Injectable } from '@nestjs/common';
import { and, eq, gt, sql } from 'drizzle-orm';
import { UNIT_OF_WORK, type UnitOfWork } from '../../../database/unit-of-work.js';
import type { LlmCache } from '../../application/ports.js';
import type { CachedTurn } from '../../domain/llm-cache.js';
import { llmCache } from './schema.js';

/** The `llm_cache` table: one row per tenant and key, overwritten by a later turn. */
@Injectable()
export class PostgresLlmCache implements LlmCache {
  constructor(@Inject(UNIT_OF_WORK) private readonly uow: UnitOfWork) {}

  async get(tenantId: string, key: string, now: Date): Promise<CachedTurn | null> {
    const [row] = await this.uow.queryable
      .select({ turn: llmCache.turn })
      .from(llmCache)
      .where(and(eq(llmCache.tenantId, tenantId), eq(llmCache.cacheKey, key), gt(llmCache.expiresAt, now)))
      .limit(1);
    return (row?.turn as CachedTurn | undefined) ?? null;
  }

  async put(tenantId: string, key: string, turn: CachedTurn, expiresAt: Date): Promise<void> {
    await this.uow.queryable
      .insert(llmCache)
      .values({ tenantId, cacheKey: key, turn, expiresAt })
      .onConflictDoUpdate({
        target: [llmCache.tenantId, llmCache.cacheKey],
        set: { turn, expiresAt, createdAt: sql`now()` },
      });
  }

  /** In batches, so a sweep after a quiet week is many short deletes rather than one long one. */
  async prune(now: Date, limit: number): Promise<number> {
    const result = await this.uow.queryable.execute(sql`
      DELETE FROM llm_cache
      WHERE ctid IN (SELECT ctid FROM llm_cache WHERE expires_at <= ${now} LIMIT ${limit})
    `);
    return result.rowCount ?? 0;
  }
}

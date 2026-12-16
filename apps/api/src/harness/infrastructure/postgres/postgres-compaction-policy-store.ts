import { Inject, Injectable } from '@nestjs/common';
import type { CompactionPolicy } from '@junction/shared/v1';
import { and, asc, eq, sql } from 'drizzle-orm';
import { UNIT_OF_WORK, type UnitOfWork } from '../../../database/unit-of-work.js';
import type { CompactionPolicyStore } from '../../application/compaction.js';
import type { CompactionPolicyRecord } from '../../domain/compaction.js';
import { compactionPolicy } from './schema.js';

/** The `compaction_policy` table. */
@Injectable()
export class PostgresCompactionPolicyStore implements CompactionPolicyStore {
  constructor(@Inject(UNIT_OF_WORK) private readonly uow: UnitOfWork) {}

  async get(tenantId: string, name: string): Promise<CompactionPolicyRecord | null> {
    const [row] = await this.uow.queryable
      .select()
      .from(compactionPolicy)
      .where(and(eq(compactionPolicy.tenantId, tenantId), eq(compactionPolicy.name, name)))
      .limit(1);
    return row ? toStored(row) : null;
  }

  async put(tenantId: string, name: string, policy: CompactionPolicy): Promise<CompactionPolicyRecord> {
    const [row] = await this.uow.queryable
      .insert(compactionPolicy)
      .values({ tenantId, name, policy })
      .onConflictDoUpdate({ target: [compactionPolicy.tenantId, compactionPolicy.name], set: { policy, updatedAt: sql`now()` } })
      .returning();
    if (!row) throw new Error(`compaction policy ${name} was not written`);
    return toStored(row);
  }

  async list(tenantId: string): Promise<CompactionPolicyRecord[]> {
    const rows = await this.uow.queryable
      .select()
      .from(compactionPolicy)
      .where(eq(compactionPolicy.tenantId, tenantId))
      .orderBy(asc(compactionPolicy.name));
    return rows.map(toStored);
  }

  async remove(tenantId: string, name: string): Promise<boolean> {
    const deleted = await this.uow.queryable
      .delete(compactionPolicy)
      .where(and(eq(compactionPolicy.tenantId, tenantId), eq(compactionPolicy.name, name)))
      .returning({ name: compactionPolicy.name });
    return deleted.length > 0;
  }
}

function toStored(row: typeof compactionPolicy.$inferSelect): CompactionPolicyRecord {
  return { name: row.name, policy: row.policy as CompactionPolicy, updatedAt: row.updatedAt };
}

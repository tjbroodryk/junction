import { Inject, Injectable } from '@nestjs/common';
import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { UNIT_OF_WORK, type UnitOfWork } from '../../../database/unit-of-work.js';
import type { ModelDeploymentStore } from '../../application/model-deployment-store.js';
import type { ModelDeploymentRecord } from '../../domain/deployments.js';
import { modelDeployment, type ModelDeploymentRow } from './schema.js';

@Injectable()
export class PostgresModelDeploymentStore implements ModelDeploymentStore {
  constructor(@Inject(UNIT_OF_WORK) private readonly uow: UnitOfWork) {}

  async byKeys(keys: readonly string[]): Promise<ModelDeploymentRecord[]> {
    if (keys.length === 0) return [];
    return (await this.uow.queryable.select().from(modelDeployment).where(inArray(modelDeployment.key, [...keys]))).map(toRecord);
  }

  async visibleTo(owner: string | null): Promise<ModelDeploymentRecord[]> {
    const rows = await this.uow.queryable
      .select()
      .from(modelDeployment)
      .where(owner ? or(isNull(modelDeployment.tenantId), eq(modelDeployment.tenantId, owner)) : isNull(modelDeployment.tenantId))
      .orderBy(modelDeployment.tenantId, modelDeployment.id);
    return rows.map(toRecord);
  }

  async ownedBy(owner: string | null): Promise<ModelDeploymentRecord[]> {
    const rows = await this.uow.queryable
      .select()
      .from(modelDeployment)
      .where(owned(owner))
      .orderBy(modelDeployment.id);
    return rows.map(toRecord);
  }

  async upsert(record: ModelDeploymentRecord): Promise<ModelDeploymentRecord> {
    const values = { model: record.model, provider: record.provider, externalModelId: record.externalModelId, credential: record.credential };
    const [row] = await this.uow.queryable
      .insert(modelDeployment)
      .values({ key: record.key, id: record.id, tenantId: record.tenantId, ...values })
      .onConflictDoUpdate({ target: modelDeployment.key, set: { ...values, updatedAt: sql`now()` } })
      .returning();
    return toRecord(row as ModelDeploymentRow);
  }

  async remove(owner: string | null, key: string): Promise<boolean> {
    const rows = await this.uow.queryable
      .delete(modelDeployment)
      .where(and(eq(modelDeployment.key, key), owned(owner)))
      .returning({ key: modelDeployment.key });
    return rows.length > 0;
  }
}

function owned(owner: string | null) {
  return owner ? eq(modelDeployment.tenantId, owner) : isNull(modelDeployment.tenantId);
}

function toRecord(row: ModelDeploymentRow): ModelDeploymentRecord {
  return {
    key: row.key,
    id: row.id,
    tenantId: row.tenantId,
    model: row.model,
    provider: row.provider,
    externalModelId: row.externalModelId,
    credential: row.credential,
  };
}

import { Inject, Injectable } from '@nestjs/common';
import type { KeyMode } from '@junction/shared/v1';
import { and, eq, inArray, notInArray, sql } from 'drizzle-orm';
import { UNIT_OF_WORK, type UnitOfWork } from '../../../database/unit-of-work.js';
import type { TenantStore } from '../../application/tenant-store.js';
import type { TenantChanges, TenantRecord } from '../../domain/tenant.js';
import { tenant, type TenantRow } from './schema.js';

@Injectable()
export class PostgresTenantStore implements TenantStore {
  constructor(@Inject(UNIT_OF_WORK) private readonly uow: UnitOfWork) {}

  /** A read when it exists, which is nearly always: the insert is for the first request. */
  async ensure(id: string): Promise<TenantRecord> {
    const found = await this.byId(id);
    if (found) return found;
    await this.uow.queryable.insert(tenant).values({ id }).onConflictDoNothing({ target: tenant.id });
    return (await this.byId(id)) as TenantRecord;
  }

  async list(): Promise<TenantRecord[]> {
    return (await this.uow.queryable.select().from(tenant).orderBy(tenant.createdAt)).map(toRecord);
  }

  async byId(id: string): Promise<TenantRecord | null> {
    const [row] = await this.uow.queryable.select().from(tenant).where(eq(tenant.id, id)).limit(1);
    return row ? toRecord(row) : null;
  }

  async update(id: string, changes: TenantChanges): Promise<TenantRecord | null> {
    const [row] = await this.uow.queryable
      .update(tenant)
      .set({
        ...(changes.keyMode !== undefined ? { keyMode: changes.keyMode } : {}),
        ...(changes.disabled !== undefined ? { disabledAt: changes.disabled ? sql`coalesce(${tenant.disabledAt}, now())` : null } : {}),
        updatedAt: sql`now()`,
      })
      .where(eq(tenant.id, id))
      .returning();
    return row ? toRecord(row) : null;
  }

  async manage(ids: readonly string[]): Promise<string[]> {
    if (ids.length > 0) await this.uow.queryable.update(tenant).set({ managed: true, updatedAt: sql`now()` }).where(inArray(tenant.id, [...ids]));
    const released = await this.uow.queryable
      .update(tenant)
      .set({ managed: false, updatedAt: sql`now()` })
      .where(and(eq(tenant.managed, true), ids.length > 0 ? notInArray(tenant.id, [...ids]) : sql`true`))
      .returning({ id: tenant.id });
    return released.map(({ id }) => id);
  }
}

function toRecord(row: TenantRow): TenantRecord {
  return {
    id: row.id,
    keyMode: row.keyMode as KeyMode | null,
    managed: row.managed,
    disabledAt: row.disabledAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

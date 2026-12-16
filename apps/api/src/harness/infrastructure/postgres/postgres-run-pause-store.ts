import { Inject, Injectable } from '@nestjs/common';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { UNIT_OF_WORK, type UnitOfWork } from '../../../database/unit-of-work.js';
import { CLOCK, type Clock } from '../../../kernel/index.js';
import type { RunPauseStore } from '../../application/ports.js';
import type { RunPause } from '../../domain/run.js';
import { runPause, type RunPauseRow } from './schema.js';

/** Pauses as `run_pause` rows, which the queries that hand out work read themselves (`pausedRun`). */
@Injectable()
export class PostgresRunPauseStore implements RunPauseStore {
  readonly inSql = true;

  constructor(
    @Inject(UNIT_OF_WORK) private readonly uow: UnitOfWork,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async pause(tenantId: string, groupKey: string | null, reason: string | null): Promise<RunPause> {
    // The no-op update is what makes the existing row come back.
    const [row] = await this.uow.queryable
      .insert(runPause)
      .values({ tenantId, groupKey, reason, pausedAt: this.clock.now() })
      .onConflictDoUpdate({ target: [runPause.tenantId, runPause.groupKey], set: { tenantId: sql`EXCLUDED.tenant_id` } })
      .returning();
    return toPause(row!);
  }

  async resume(tenantId: string, groupKey: string | null): Promise<boolean> {
    const rows = await this.uow.queryable
      .delete(runPause)
      .where(and(eq(runPause.tenantId, tenantId), groupKey === null ? isNull(runPause.groupKey) : eq(runPause.groupKey, groupKey)))
      .returning({ tenantId: runPause.tenantId });
    return rows.length > 0;
  }

  async list(tenantId: string): Promise<RunPause[]> {
    const rows = await this.uow.queryable.select().from(runPause).where(eq(runPause.tenantId, tenantId));
    return rows.map(toPause);
  }

  async listAll(): Promise<RunPause[]> {
    const rows = await this.uow.queryable.select().from(runPause);
    return rows.map(toPause);
  }
}

function toPause(row: RunPauseRow): RunPause {
  return { tenantId: row.tenantId, groupKey: row.groupKey, reason: row.reason, pausedAt: row.pausedAt };
}

import { Inject, Injectable } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { UNIT_OF_WORK, type UnitOfWork } from '../../../database/unit-of-work.js';
import type { DedupeStore } from '../../application/dedupe.js';
import { workflowDedupe } from './schema.js';

/** The `workflow_dedupe` table: an insert that loses to an existing holder, then a read of who holds it. */
@Injectable()
export class PostgresDedupeStore implements DedupeStore {
  constructor(@Inject(UNIT_OF_WORK) private readonly uow: UnitOfWork) {}

  async take(input: { tenantId: string; workflowName: string; nodeId: string; key: string; window: string; runId: string }): Promise<boolean> {
    await this.uow.queryable.insert(workflowDedupe).values(input).onConflictDoNothing();
    const [holder] = await this.uow.queryable
      .select({ runId: workflowDedupe.runId })
      .from(workflowDedupe)
      .where(
        and(
          eq(workflowDedupe.tenantId, input.tenantId),
          eq(workflowDedupe.workflowName, input.workflowName),
          eq(workflowDedupe.nodeId, input.nodeId),
          eq(workflowDedupe.key, input.key),
          eq(workflowDedupe.window, input.window),
        ),
      )
      .limit(1);
    return holder?.runId === input.runId;
  }
}

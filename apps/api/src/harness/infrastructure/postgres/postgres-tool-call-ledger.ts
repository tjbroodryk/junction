import { Inject, Injectable } from '@nestjs/common';
import { and, eq, sql } from 'drizzle-orm';
import { UNIT_OF_WORK, type UnitOfWork } from '../../../database/unit-of-work.js';
import { ToolCallId } from '../../../kernel/index.js';
import { toolCall } from '../../../tools/infrastructure/postgres/schema.js';
import type { ToolCallLedger, ToolCallResolution } from '../../application/interrupt.service.js';

/** The `tool_call` table, written beside the interrupt so the SDK endpoints can list what is owed. */
@Injectable()
export class PostgresToolCallLedger implements ToolCallLedger {
  constructor(@Inject(UNIT_OF_WORK) private readonly uow: UnitOfWork) {}

  async record(input: {
    tenantId: string;
    conversationId: string | null;
    runId: string;
    frameId: string;
    interruptId: string;
    toolCallId: string;
    toolName: string;
    ordinal: number;
    input: unknown;
    awaitingApproval: boolean;
  }): Promise<void> {
    if (!input.conversationId) return;
    await this.uow.queryable
      .insert(toolCall)
      .values({
        id: ToolCallId.create().value,
        conversationId: input.conversationId,
        tenantId: input.tenantId,
        toolCallId: input.toolCallId,
        toolName: input.toolName,
        ordinal: input.ordinal,
        input: input.input ?? {},
        status: 'input_available',
        handoutState: input.awaitingApproval ? 'waiting' : 'leased',
        leasedAt: input.awaitingApproval ? null : sql`now()`,
        runId: input.runId,
        frameId: input.frameId,
        interruptId: input.interruptId,
      })
      .onConflictDoNothing({ target: [toolCall.conversationId, toolCall.toolCallId] });
  }

  async approved(interruptId: string): Promise<void> {
    await this.uow.queryable
      .update(toolCall)
      .set({ handoutState: 'leased', leasedAt: sql`now()` })
      .where(eq(toolCall.interruptId, interruptId));
  }

  async resolved(
    interruptId: string,
    outcome: { status: ToolCallResolution; output?: unknown; errorText?: string; reason?: string; resolvedBy?: string | null },
  ): Promise<void> {
    await this.uow.queryable
      .update(toolCall)
      .set({
        status: outcome.status,
        output: outcome.output ?? null,
        errorText: outcome.errorText ?? null,
        denialReason: outcome.reason ?? null,
        resolvedBy: outcome.resolvedBy ?? null,
        completedAt: sql`now()`,
      })
      .where(and(eq(toolCall.interruptId, interruptId), sql`${toolCall.completedAt} IS NULL`));
  }
}

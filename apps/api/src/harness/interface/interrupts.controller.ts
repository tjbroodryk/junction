import { Body, Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import { observe } from '@junction/observability';
import { APPROVE_MANY_MAX, type ApproveManyBody, type ApproveManyResult, type Interrupt as WireInterrupt, type ResolveInterruptBody, type ResolveInterruptResult } from '@junction/shared/v1';
import { InvariantViolation } from '../../kernel/index.js';
import { SERVICE_ACTOR, type TenantContext } from '../../tenancy/domain/caller.js';
import { CurrentTenant } from '../../tenancy/interface/current-caller.decorator.js';
import { RequireAccess } from '../../tenancy/interface/access.decorator.js';
import { InterruptService, type ApprovalTarget } from '../application/interrupt.service.js';
import { interruptToWire } from './wire.js';

/**
 * Resolving an interrupt. One endpoint for every kind.
 *
 * A tool result, an approval, a person's answer, an event: the body is read
 * by the interrupt's kind and the run continues. Resolving something already
 * resolved reports `applied: false` rather than a conflict, because a
 * retrying caller is the normal case.
 */
@Controller('interrupts')
export class InterruptsController {
  constructor(private readonly interrupts: InterruptService) {}

  /**
   * One answer for many approvals: `ids`, or every approval waiting under
   * `runId`'s tree, for `tools` when given. Nothing is answered if an id is
   * unknown or not an approval.
   */
  @Post('approve')
  @HttpCode(200)
  @RequireAccess('tenant')
  async approveMany(@CurrentTenant() tenant: TenantContext, @Body() body: ApproveManyBody): Promise<ApproveManyResult> {
    if (!body || typeof body.approved !== 'boolean') throw new InvariantViolation('`approved` is required: true or false.');
    if ((body.ids === undefined) === (body.runId === undefined)) throw new InvariantViolation('Give `ids` or `runId`, one of them.');
    if (body.ids !== undefined && (!Array.isArray(body.ids) || body.ids.length === 0 || body.ids.length > APPROVE_MANY_MAX || body.ids.some((id) => typeof id !== 'string'))) {
      throw new InvariantViolation(`\`ids\` is one to ${APPROVE_MANY_MAX} interrupt ids.`);
    }
    if (body.tools !== undefined && (body.runId === undefined || !Array.isArray(body.tools) || body.tools.some((tool) => typeof tool !== 'string'))) {
      throw new InvariantViolation('`tools` is a list of tool names, and goes with `runId`.');
    }
    const target: ApprovalTarget = body.ids
      ? { kind: 'ids', ids: body.ids }
      : { kind: 'run', runId: body.runId!, ...(body.tools ? { tools: body.tools } : {}) };
    const answered = await observe('interrupts.approve_many', () =>
      this.interrupts.resolveApprovals(
        tenant.tenantId.value,
        target,
        { approved: body.approved, ...(typeof body.reason === 'string' ? { reason: body.reason } : {}) },
        body.resolvedBy ?? SERVICE_ACTOR,
      ),
    );
    return {
      results: answered.map(({ interrupt, applied }) => ({ id: interrupt.id, runId: interrupt.runId, toolName: String(interrupt.payload.toolName), applied })),
    };
  }

  @Get(':id')
  @RequireAccess('tenant')
  async get(@CurrentTenant() tenant: TenantContext, @Param('id') id: string): Promise<WireInterrupt> {
    return interruptToWire(await this.interrupts.get(tenant.tenantId.value, id));
  }

  /** A worker serving every tenant's calls names each call's tenant, as `ToolWork.tenantId` gave it. */
  @Post(':id/resolve')
  @HttpCode(200)
  @RequireAccess('tenant')
  async resolve(
    @CurrentTenant() tenant: TenantContext,
    @Param('id') id: string,
    @Body() body: ResolveInterruptBody,
  ): Promise<ResolveInterruptResult> {
    if (!body || typeof body.resolution !== 'object' || body.resolution === null) {
      throw new InvariantViolation('A `resolution` object is required.');
    }
    if (body.handout !== undefined && !(Number.isInteger(body.handout) && body.handout >= 1)) {
      throw new InvariantViolation('`handout` is the `ToolWork.handout` the result is for: a whole number from 1.');
    }
    const { interrupt, applied, replayed } = await observe('interrupts.resolve', () =>
      this.interrupts.resolve(tenant.tenantId.value, id, body.resolution, body.resolvedBy ?? SERVICE_ACTOR, body.handout),
    );
    return { interrupt: interruptToWire(interrupt), applied, ...(replayed ? { replayed } : {}) };
  }
}

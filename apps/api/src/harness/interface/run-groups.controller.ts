import { Body, Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import type { CancelRunBody, PauseBody, PauseState, RunGroupSummary } from '@junction/shared/v1';
import type { TenantContext } from '../../tenancy/domain/caller.js';
import { CurrentTenant } from '../../tenancy/interface/current-caller.decorator.js';
import { RequireAccess } from '../../tenancy/interface/access.decorator.js';
import { Harness } from '../application/harness.js';
import { RunControls } from '../application/run-controls.js';
import { RunService } from '../application/run.service.js';
import { pauseToWire } from './wire.js';

/**
 * A batch of runs under one group key.
 *
 * The caller touches the group while it sends, closes it when it has sent
 * its last run, and anything waiting on the group — a `wait_group` node, a
 * progress bar — hears when it settles. Cancelling the group cancels every
 * run in it; pausing it pauses them all between steps, runs sent into it
 * afterwards included, until it is resumed.
 */
@Controller('run-groups')
export class RunGroupsController {
  constructor(
    private readonly runs: RunService,
    private readonly controls: RunControls,
    private readonly harness: Harness,
  ) {}

  @Get(':groupKey')
  @RequireAccess('tenant')
  async get(@CurrentTenant() tenant: TenantContext, @Param('groupKey') groupKey: string): Promise<RunGroupSummary> {
    return this.runs.groupSummary(tenant.tenantId.value, groupKey);
  }

  /** The caller is still sending. Resets the staleness clock. */
  @Post(':groupKey/touch')
  @HttpCode(204)
  @RequireAccess('tenant')
  async touch(@CurrentTenant() tenant: TenantContext, @Param('groupKey') groupKey: string): Promise<void> {
    await this.runs.touchGroup(tenant.tenantId.value, groupKey);
  }

  @Post(':groupKey/close')
  @RequireAccess('tenant')
  async close(@CurrentTenant() tenant: TenantContext, @Param('groupKey') groupKey: string): Promise<RunGroupSummary> {
    const summary = await this.runs.closeGroup(tenant.tenantId.value, groupKey);
    await this.harness.settleGroupIfDone(tenant.tenantId.value, groupKey);
    return summary;
  }

  @Post(':groupKey/cancel')
  @RequireAccess('tenant')
  async cancel(
    @CurrentTenant() tenant: TenantContext,
    @Param('groupKey') groupKey: string,
    @Body() body: CancelRunBody,
  ): Promise<{ cancelled: number }> {
    const cancelled = await this.controls.cancel(tenant.tenantId.value, groupKey, body?.reason ?? 'group cancelled');
    return { cancelled };
  }

  /** Pausing a paused group keeps its first pause. */
  @Post(':groupKey/pause')
  @RequireAccess('tenant')
  async pause(@CurrentTenant() tenant: TenantContext, @Param('groupKey') groupKey: string, @Body() body: PauseBody): Promise<PauseState> {
    return pauseToWire(await this.controls.pause(tenant.tenantId.value, groupKey, body?.reason ?? null));
  }

  @Post(':groupKey/resume')
  @RequireAccess('tenant')
  async resume(@CurrentTenant() tenant: TenantContext, @Param('groupKey') groupKey: string): Promise<PauseState> {
    await this.controls.resume(tenant.tenantId.value, groupKey);
    return pauseToWire(null);
  }
}

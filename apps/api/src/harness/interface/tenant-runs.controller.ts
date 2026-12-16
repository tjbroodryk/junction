import { Body, Controller, Get, Param, Post } from '@nestjs/common';
import type { CancelRunBody, PauseBody, PauseState } from '@junction/shared/v1';
import { TenantSettings } from '../../tenancy/application/tenant-settings.js';
import { RequireAccess } from '../../tenancy/interface/access.decorator.js';
import { RunControls } from '../application/run-controls.js';
import { pauseToWire } from './wire.js';

/**
 * A tenant's runs, all at once, across the install: the operator's stop
 * switch. A request for the tenant pauses and cancels its own run groups;
 * these do it to the whole tenant. Pause state is operational, not config, so
 * a deployment config that lists the tenant does not refuse these.
 */
@Controller('tenants/:id')
export class TenantRunsController {
  constructor(
    private readonly controls: RunControls,
    private readonly tenants: TenantSettings,
  ) {}

  @Get('pause')
  @RequireAccess('deployment')
  async pauseState(@Param('id') id: string): Promise<PauseState> {
    return pauseToWire(await this.controls.pauseOf(await this.existing(id), null));
  }

  /** Every run in the tenant stops between steps, and runs it starts meanwhile wait. Pausing a paused tenant keeps its first pause. */
  @Post('pause')
  @RequireAccess('deployment')
  async pause(@Param('id') id: string, @Body() body: PauseBody): Promise<PauseState> {
    return pauseToWire(await this.controls.pause(await this.existing(id), null, body?.reason ?? null));
  }

  /** Groups paused on their own stay paused. */
  @Post('resume')
  @RequireAccess('deployment')
  async resume(@Param('id') id: string): Promise<PauseState> {
    await this.controls.resume(await this.existing(id), null);
    return pauseToWire(null);
  }

  /** Cancels every unfinished run in the tenant. How many root runs it asked. */
  @Post('cancel')
  @RequireAccess('deployment')
  async cancel(@Param('id') id: string, @Body() body: CancelRunBody): Promise<{ cancelled: number }> {
    return { cancelled: await this.controls.cancel(await this.existing(id), null, body?.reason ?? 'cancelled by the operator') };
  }

  /** Written if no request has named it yet, so a tenant can be paused before its first run. */
  private async existing(id: string): Promise<string> {
    return (await this.tenants.ensure(id)).id;
  }
}

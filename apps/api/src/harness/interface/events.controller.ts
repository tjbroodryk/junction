import { Body, Controller, HttpCode, Post } from '@nestjs/common';
import type { EmitEventBody } from '@junction/shared/v1';
import { InvariantViolation } from '../../kernel/index.js';
import type { TenantContext } from '../../tenancy/domain/caller.js';
import { CurrentTenant } from '../../tenancy/interface/current-caller.decorator.js';
import { RequireAccess } from '../../tenancy/interface/access.decorator.js';
import { InterruptService } from '../application/interrupt.service.js';

/** Events sent by the caller, delivered to every `wait_event` node waiting for them. */
@Controller('events')
export class EventsController {
  constructor(private readonly interrupts: InterruptService) {}

  @Post()
  @HttpCode(202)
  @RequireAccess('tenant')
  async emit(@CurrentTenant() tenant: TenantContext, @Body() body: EmitEventBody): Promise<{ delivered: number }> {
    if (!body || typeof body.event !== 'string' || body.event.length === 0) {
      throw new InvariantViolation('An `event` name is required.');
    }
    const delivered = await this.interrupts.deliverEvent(tenant.tenantId.value, body.event, body.payload ?? {}, body.rootRunId);
    return { delivered };
  }
}

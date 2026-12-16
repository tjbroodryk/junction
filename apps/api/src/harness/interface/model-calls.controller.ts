import { Body, Controller, HttpCode, Param, Post } from '@nestjs/common';
import { observe } from '@junction/observability';
import type { ModelCallChunksBody, ModelCallChunksResult } from '@junction/shared/v1';
import type { TenantContext } from '../../tenancy/domain/caller.js';
import { RequireAccess } from '../../tenancy/interface/access.decorator.js';
import { CurrentTenant } from '../../tenancy/interface/current-caller.decorator.js';
import { ModelCalls } from '../application/model-calls.js';

/**
 * The answer to a `model_call`, as the caller's model streams it. The call
 * itself is an interrupt and is resolved like any other, at
 * `POST /v1/interrupts/{id}/resolve`, once its chunks are in.
 */
@Controller('interrupts')
export class ModelCallsController {
  constructor(private readonly calls: ModelCalls) {}

  @Post(':id/chunks')
  @HttpCode(200)
  @RequireAccess('tenant')
  async chunks(@CurrentTenant() tenant: TenantContext, @Param('id') id: string, @Body() body: ModelCallChunksBody): Promise<ModelCallChunksResult> {
    return observe('interrupts.chunks', () => this.calls.append(tenant.tenantId.value, id, body));
  }
}

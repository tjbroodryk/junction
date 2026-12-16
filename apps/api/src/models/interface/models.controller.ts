import { Body, Controller, Delete, Get, HttpCode, Param, Put } from '@nestjs/common';
import type { ModelInfo, PutDeploymentBody } from '@junction/shared/v1';
import { refuseWhenManaged } from '../../deployment/domain/config.js';
import type { TenantContext } from '../../tenancy/domain/caller.js';
import { CurrentTenant } from '../../tenancy/interface/current-caller.decorator.js';
import { RequireAccess } from '../../tenancy/interface/access.decorator.js';
import { ModelDeployments } from '../application/model-deployments.js';

/**
 * The models a definition can name: the supported models this install
 * offers, the platform's model deployments of them, and the tenant's own (its
 * Azure deployment of a GPT model, say), which win over either of the same
 * id. A tenant registers a model deployment of a supported model, never a model.
 */
@Controller('models')
export class ModelsController {
  constructor(private readonly models: ModelDeployments) {}

  @Get()
  @RequireAccess('tenant')
  async list(@CurrentTenant() tenant: TenantContext): Promise<ModelInfo[]> {
    return this.models.list(tenant.tenantId.value);
  }

  @Get(':id')
  @RequireAccess('tenant')
  async get(@CurrentTenant() tenant: TenantContext, @Param('id') id: string): Promise<ModelInfo> {
    return this.models.require(tenant.tenantId.value, id);
  }

  /** A model deployment of a supported model under `id`: `{ model, provider?, externalModelId?, credential? }`. */
  @Put(':id')
  @RequireAccess('tenant')
  async put(@CurrentTenant() tenant: TenantContext, @Param('id') id: string, @Body() body: PutDeploymentBody): Promise<ModelInfo> {
    refuseWhenManaged(tenant, 'model deployments');
    return this.models.put(tenant.tenantId.value, id, body);
  }

  @Delete(':id')
  @HttpCode(204)
  @RequireAccess('tenant')
  async remove(@CurrentTenant() tenant: TenantContext, @Param('id') id: string): Promise<void> {
    refuseWhenManaged(tenant, 'model deployments');
    await this.models.remove(tenant.tenantId.value, id);
  }
}

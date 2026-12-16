import { Body, Controller, Get, Param, Put } from '@nestjs/common';
import type { PutTenantBody, Tenant } from '@junction/shared/v1';
import { TenantSettings } from '../application/tenant-settings.js';
import { RequireAccess } from './access.decorator.js';
import { tenantToWire } from './wire.js';

/**
 * Tenants, across the install. None needs creating: the first request that
 * names one does. This is for seeing them, and for setting one's key mode or
 * disabling it, before or after.
 */
@Controller('tenants')
export class TenantsController {
  constructor(private readonly settings: TenantSettings) {}

  @Get()
  @RequireAccess('deployment')
  async list(): Promise<Tenant[]> {
    return (await this.settings.list()).map((tenant) => tenantToWire(tenant, this.settings.defaultKeyMode));
  }

  @Get(':id')
  @RequireAccess('deployment')
  async get(@Param('id') id: string): Promise<Tenant> {
    return tenantToWire(await this.settings.get(id), this.settings.defaultKeyMode);
  }

  /** Who pays for its model calls, and whether its requests are let in. A disabled tenant's are refused. */
  @Put(':id')
  @RequireAccess('deployment')
  async put(@Param('id') id: string, @Body() body: PutTenantBody): Promise<Tenant> {
    const updated = await this.settings.update(id, {
      ...(body?.keyMode !== undefined ? { keyMode: body.keyMode } : {}),
      ...(body?.disabled !== undefined ? { disabled: body.disabled } : {}),
    });
    return tenantToWire(updated, this.settings.defaultKeyMode);
  }
}

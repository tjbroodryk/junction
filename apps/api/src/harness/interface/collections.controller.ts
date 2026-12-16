import { Body, Controller, Get, HttpCode, Param, Post, Put } from '@nestjs/common';
import type { CollectionDefinition } from '@junction/shared/v1';
import type { TenantContext } from '../../tenancy/domain/caller.js';
import { CurrentTenant } from '../../tenancy/interface/current-caller.decorator.js';
import { RequireAccess } from '../../tenancy/interface/access.decorator.js';
import { CollectionService } from '../application/collections.js';
import { collectionToWire, type WireCollection } from './wire.js';

/** Collections that `collect` nodes append to, and that flush into runs of their workflow. */
@Controller('collections')
export class CollectionsController {
  constructor(private readonly collections: CollectionService) {}

  @Put(':name')
  @RequireAccess('tenant')
  async put(@CurrentTenant() tenant: TenantContext, @Param('name') name: string, @Body() body: CollectionDefinition): Promise<Pick<WireCollection, 'name' | 'nextFlushAt'>> {
    const { nextFlushAt } = await this.collections.put(tenant.tenantId.value, name, body);
    return { name, nextFlushAt: nextFlushAt?.toISOString() ?? null };
  }

  @Get(':name')
  @RequireAccess('tenant')
  async get(@CurrentTenant() tenant: TenantContext, @Param('name') name: string): Promise<WireCollection> {
    return collectionToWire(await this.collections.get(tenant.tenantId.value, name));
  }

  /** Flush now, whatever the policy says. */
  @Post(':name/flush')
  @HttpCode(200)
  @RequireAccess('tenant')
  async flush(@CurrentTenant() tenant: TenantContext, @Param('name') name: string) {
    return { flushed: await this.collections.flush(tenant.tenantId.value, name) };
  }
}

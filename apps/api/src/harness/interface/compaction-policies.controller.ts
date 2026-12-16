import { Body, Controller, Delete, Get, HttpCode, Param, Put } from '@nestjs/common';
import type { PutCompactionPolicyBody, StoredCompactionPolicy } from '@junction/shared/v1';
import { refuseWhenManaged } from '../../deployment/domain/config.js';
import { InvariantViolation } from '../../kernel/index.js';
import type { TenantContext } from '../../tenancy/domain/caller.js';
import { CurrentTenant } from '../../tenancy/interface/current-caller.decorator.js';
import { RequireAccess } from '../../tenancy/interface/access.decorator.js';
import { CompactionService } from '../application/compaction.js';
import { compactionPolicyToWire } from './wire.js';

/**
 * A tenant's compaction policies. A definition names one with
 * `compaction: { kind: 'named', name }`; the one named `default` applies wherever a
 * definition names none. Configuring how runs behave rides on the run scopes.
 */
@Controller('compaction-policies')
export class CompactionPoliciesController {
  constructor(private readonly compaction: CompactionService) {}

  @Put(':name')
  @RequireAccess('tenant')
  async put(@CurrentTenant() tenant: TenantContext, @Param('name') name: string, @Body() body: PutCompactionPolicyBody): Promise<StoredCompactionPolicy> {
    refuseWhenManaged(tenant, 'compaction policies');
    if (!body || typeof body !== 'object' || !('policy' in body)) throw new InvariantViolation('The body is `{ policy }`.');
    return compactionPolicyToWire(await this.compaction.put(tenant.tenantId.value, name, body.policy));
  }

  @Get()
  @RequireAccess('tenant')
  async list(@CurrentTenant() tenant: TenantContext): Promise<StoredCompactionPolicy[]> {
    return (await this.compaction.list(tenant.tenantId.value)).map(compactionPolicyToWire);
  }

  @Get(':name')
  @RequireAccess('tenant')
  async get(@CurrentTenant() tenant: TenantContext, @Param('name') name: string): Promise<StoredCompactionPolicy> {
    return compactionPolicyToWire(await this.compaction.get(tenant.tenantId.value, name));
  }

  @Delete(':name')
  @HttpCode(204)
  @RequireAccess('tenant')
  async remove(@CurrentTenant() tenant: TenantContext, @Param('name') name: string): Promise<void> {
    refuseWhenManaged(tenant, 'compaction policies');
    await this.compaction.remove(tenant.tenantId.value, name);
  }
}

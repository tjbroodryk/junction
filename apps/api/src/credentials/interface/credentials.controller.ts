import { Body, Controller, Delete, Get, HttpCode, Param, Put } from '@nestjs/common';
import type { ProviderCredential, PutCredentialBody } from '@junction/shared/v1';
import { NotFound } from '../../kernel/index.js';
import { refuseWhenManaged } from '../../deployment/domain/config.js';
import type { TenantContext } from '../../tenancy/domain/caller.js';
import { CurrentTenant } from '../../tenancy/interface/current-caller.decorator.js';
import { RequireAccess } from '../../tenancy/interface/access.decorator.js';
import { CredentialService } from '../application/credential.service.js';
import { credentialToWire } from './wire.js';

/**
 * A tenant's own credentials (BYOK). The secret is written to the vault and
 * never comes back; what a read returns is everything else about it.
 */
@Controller('credentials')
export class CredentialsController {
  constructor(private readonly credentials: CredentialService) {}

  @Get()
  @RequireAccess('tenant')
  async list(@CurrentTenant() tenant: TenantContext): Promise<ProviderCredential[]> {
    return (await this.credentials.list(tenant.tenantId.value)).map(credentialToWire);
  }

  /** By name: the provider's own name for the default, or any name with `provider` in the body. */
  @Put(':name')
  @RequireAccess('tenant')
  async put(@CurrentTenant() tenant: TenantContext, @Param('name') name: string, @Body() body: PutCredentialBody): Promise<ProviderCredential> {
    refuseWhenManaged(tenant, 'credentials');
    return credentialToWire(await this.credentials.put(tenant.tenantId.value, name, body));
  }

  @Delete(':name')
  @HttpCode(204)
  @RequireAccess('tenant')
  async remove(@CurrentTenant() tenant: TenantContext, @Param('name') name: string): Promise<void> {
    refuseWhenManaged(tenant, 'credentials');
    if (!(await this.credentials.remove(tenant.tenantId.value, name))) throw new NotFound('credential', name);
  }
}

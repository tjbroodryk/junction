import { Body, Controller, Delete, Get, HttpCode, Put, Query } from '@nestjs/common';
import type { PutPolicyBody, RateLimitPolicy, ResolvedPolicy } from '@junction/shared/v1';
import { refuseWhenManaged } from '../../deployment/domain/config.js';
import { InvariantViolation } from '../../kernel/index.js';
import type { TenantContext } from '../../tenancy/domain/caller.js';
import { CurrentTenant } from '../../tenancy/interface/current-caller.decorator.js';
import { RequireAccess } from '../../tenancy/interface/access.decorator.js';
import { Policies } from '../application/policies.js';
import { policyToWire } from './wire.js';

/**
 * A tenant's rate limits, the tenant named by `Junction-Tenant` as on every
 * other route: its own policies over this install's defaults, which of them
 * a key resolves to, and the writes. The service key is the application's,
 * so a write here is the application setting a limit for one of its
 * tenants, before or after any run has named it. The deployment config owns
 * them for a tenant it lists, and a write to one of those is refused.
 */
@Controller('policies')
export class PoliciesController {
  constructor(private readonly policies: Policies) {}

  /** The tenant's own policies, then the defaults it falls back to. */
  @Get()
  @RequireAccess('tenant')
  async list(@CurrentTenant() tenant: TenantContext): Promise<RateLimitPolicy[]> {
    return (await this.policies.forTenant(tenant.tenantId.value)).map(policyToWire);
  }

  /** Which policy a key resolves to, and how full its bucket is: the same match the limiter makes. */
  @Get('resolve')
  @RequireAccess('tenant')
  async resolve(@CurrentTenant() tenant: TenantContext, @Query('key') key: string | undefined): Promise<ResolvedPolicy> {
    if (!key) throw new InvariantViolation('Name the resource key: `?key=`.');
    const resolved = await this.policies.resolve(tenant.tenantId.value, key);
    return { ...resolved, policy: resolved.policy ? policyToWire(resolved.policy) : null };
  }

  /** Writes the tenant's policy for a pattern, replacing one that is there. */
  @Put()
  @RequireAccess('tenant')
  async put(@CurrentTenant() tenant: TenantContext, @Body() body: PutPolicyBody): Promise<RateLimitPolicy> {
    if (!body || typeof body.pattern !== 'string') throw new InvariantViolation('The body is `{ pattern, capacity, refillAmount, refillPeriodMs, returnsOnRelease?, horizonMs? }`.');
    refuseWhenManaged(tenant, 'rate-limit policies');
    return policyToWire(await this.policies.putForTenant(tenant.tenantId.value, body));
  }

  @Delete()
  @HttpCode(204)
  @RequireAccess('tenant')
  async remove(@CurrentTenant() tenant: TenantContext, @Query('pattern') pattern: string | undefined): Promise<void> {
    if (!pattern) throw new InvariantViolation('Name the policy: `?pattern=`.');
    refuseWhenManaged(tenant, 'rate-limit policies');
    await this.policies.removeForTenant(tenant.tenantId.value, pattern);
  }
}

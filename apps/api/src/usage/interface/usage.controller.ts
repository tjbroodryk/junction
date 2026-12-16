import { Controller, Get, Query } from '@nestjs/common';
import type { UsageSummary } from '@junction/shared/v1';
import { InvariantViolation } from '../../kernel/index.js';
import type { TenantContext } from '../../tenancy/domain/caller.js';
import { CurrentTenant } from '../../tenancy/interface/current-caller.decorator.js';
import { RequireAccess } from '../../tenancy/interface/access.decorator.js';
import { UsageReports } from '../application/usage-reports.js';

/** What the tenant's model calls used and cost. `from` and `to` are ISO times; the default is the last 30 days. */
@Controller('usage')
export class UsageController {
  constructor(private readonly reports: UsageReports) {}

  @Get()
  @RequireAccess('tenant')
  async summary(@CurrentTenant() tenant: TenantContext, @Query('from') from?: string, @Query('to') to?: string): Promise<UsageSummary> {
    return this.reports.summary(tenant.tenantId.value, {
      ...(from ? { from: time(from, 'from') } : {}),
      ...(to ? { to: time(to, 'to') } : {}),
    });
  }
}

function time(value: string, name: string): Date {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) throw new InvariantViolation(`\`${name}\` is not a time: "${value}".`);
  return parsed;
}

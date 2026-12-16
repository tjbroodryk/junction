import type { KeyMode, Tenant } from '@junction/shared/v1';
import type { TenantRecord } from '../domain/tenant.js';

export function tenantToWire(tenant: TenantRecord, defaultKeyMode: KeyMode): Tenant {
  return {
    id: tenant.id,
    keyMode: tenant.keyMode ?? defaultKeyMode,
    managed: tenant.managed,
    createdAt: tenant.createdAt.toISOString(),
    disabledAt: tenant.disabledAt ? tenant.disabledAt.toISOString() : null,
  };
}

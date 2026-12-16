import { Global, Module } from '@nestjs/common';
import { TenantDirectory } from './application/tenant-directory.js';
import { TenantSettings } from './application/tenant-settings.js';
import { TENANT_STORE } from './application/tenant-store.js';
import { PostgresTenantStore } from './infrastructure/postgres/postgres-tenant-store.js';

/** Tenants, for every context: the guard resolves the caller's, credentials read its key mode, the reconciler writes them. */
@Global()
@Module({
  providers: [{ provide: TENANT_STORE, useClass: PostgresTenantStore }, TenantDirectory, TenantSettings],
  exports: [TENANT_STORE, TenantDirectory, TenantSettings],
})
export class TenancyModule {}

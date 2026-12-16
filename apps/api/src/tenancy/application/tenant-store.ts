import type { TenantChanges, TenantRecord } from '../domain/tenant.js';

export interface TenantStore {
  /**
   * The tenant, written first if no request has named it before. Two
   * callers racing on the first write both see the one that landed.
   */
  ensure(id: string): Promise<TenantRecord>;
  /** Every tenant, disabled ones included, oldest first. */
  list(): Promise<TenantRecord[]>;
  byId(id: string): Promise<TenantRecord | null>;
  /** Null when there is no such tenant. */
  update(id: string, changes: TenantChanges): Promise<TenantRecord | null>;
  /**
   * The deployment config's tenants: these become managed, every other that
   * was stops being. Returns the ones let go.
   */
  manage(ids: readonly string[]): Promise<string[]>;
}

export const TENANT_STORE = Symbol('TenantStore');

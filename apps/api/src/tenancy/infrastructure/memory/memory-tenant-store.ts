import type { TenantStore } from '../../application/tenant-store.js';
import type { TenantChanges, TenantRecord } from '../../domain/tenant.js';

export class MemoryTenantStore implements TenantStore {
  readonly tenants = new Map<string, TenantRecord>();

  constructor(private readonly now: () => Date = () => new Date()) {}

  async ensure(id: string): Promise<TenantRecord> {
    const found = this.tenants.get(id);
    if (found) return { ...found };
    const at = this.now();
    const created: TenantRecord = { id, keyMode: null, managed: false, disabledAt: null, createdAt: at, updatedAt: at };
    this.tenants.set(id, created);
    return { ...created };
  }

  async list(): Promise<TenantRecord[]> {
    return [...this.tenants.values()].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime()).map((tenant) => ({ ...tenant }));
  }

  async byId(id: string): Promise<TenantRecord | null> {
    const found = this.tenants.get(id);
    return found ? { ...found } : null;
  }

  async update(id: string, changes: TenantChanges): Promise<TenantRecord | null> {
    const found = this.tenants.get(id);
    if (!found) return null;
    const updated: TenantRecord = {
      ...found,
      ...(changes.keyMode !== undefined ? { keyMode: changes.keyMode } : {}),
      ...(changes.disabled !== undefined ? { disabledAt: changes.disabled ? (found.disabledAt ?? this.now()) : null } : {}),
      updatedAt: this.now(),
    };
    this.tenants.set(id, updated);
    return { ...updated };
  }

  async manage(ids: readonly string[]): Promise<string[]> {
    const listed = new Set(ids);
    const released: string[] = [];
    for (const [id, tenant] of this.tenants) {
      if (listed.has(id)) this.tenants.set(id, { ...tenant, managed: true, updatedAt: this.now() });
      else if (tenant.managed) {
        this.tenants.set(id, { ...tenant, managed: false, updatedAt: this.now() });
        released.push(id);
      }
    }
    return released;
  }
}

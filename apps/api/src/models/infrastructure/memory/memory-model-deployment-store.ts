import type { ModelDeploymentStore } from '../../application/model-deployment-store.js';
import type { ModelDeploymentRecord } from '../../domain/deployments.js';

export class MemoryModelDeploymentStore implements ModelDeploymentStore {
  readonly deployments = new Map<string, ModelDeploymentRecord>();

  async byKeys(keys: readonly string[]): Promise<ModelDeploymentRecord[]> {
    return keys.flatMap((key) => {
      const found = this.deployments.get(key);
      return found ? [{ ...found }] : [];
    });
  }

  async visibleTo(owner: string | null): Promise<ModelDeploymentRecord[]> {
    return this.sorted((record) => record.tenantId === null || (owner !== null && record.tenantId === owner), true);
  }

  async ownedBy(owner: string | null): Promise<ModelDeploymentRecord[]> {
    return this.sorted((record) => record.tenantId === owner, false);
  }

  async upsert(record: ModelDeploymentRecord): Promise<ModelDeploymentRecord> {
    this.deployments.set(record.key, { ...record });
    return { ...record };
  }

  async remove(owner: string | null, key: string): Promise<boolean> {
    const found = this.deployments.get(key);
    if (!found || found.tenantId !== owner) return false;
    this.deployments.delete(key);
    return true;
  }

  /** As Postgres orders them: nulls (the platform's) last under `ORDER BY tenant_id`. */
  private sorted(keep: (record: ModelDeploymentRecord) => boolean, byOwner: boolean): ModelDeploymentRecord[] {
    return [...this.deployments.values()]
      .filter(keep)
      .sort((a, b) => (byOwner ? compareOwner(a.tenantId, b.tenantId) : 0) || compare(a.id, b.id))
      .map((record) => ({ ...record }));
  }
}

function compareOwner(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return compare(a, b);
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

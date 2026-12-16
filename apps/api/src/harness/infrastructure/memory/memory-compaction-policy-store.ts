import type { CompactionPolicy } from '@junction/shared/v1';
import type { CompactionPolicyStore } from '../../application/compaction.js';
import type { CompactionPolicyRecord } from '../../domain/compaction.js';

export class MemoryCompactionPolicyStore implements CompactionPolicyStore {
  private readonly policies = new Map<string, CompactionPolicyRecord>();

  async get(tenantId: string, name: string): Promise<CompactionPolicyRecord | null> {
    return this.policies.get(`${tenantId}/${name}`) ?? null;
  }

  async put(tenantId: string, name: string, policy: CompactionPolicy): Promise<CompactionPolicyRecord> {
    const stored = { name, policy, updatedAt: new Date() };
    this.policies.set(`${tenantId}/${name}`, stored);
    return stored;
  }

  async list(tenantId: string): Promise<CompactionPolicyRecord[]> {
    return [...this.policies]
      .filter(([key]) => key.startsWith(`${tenantId}/`))
      .map(([, stored]) => stored)
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async remove(tenantId: string, name: string): Promise<boolean> {
    return this.policies.delete(`${tenantId}/${name}`);
  }
}

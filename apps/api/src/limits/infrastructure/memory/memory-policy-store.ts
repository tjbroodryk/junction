import { PolicyId } from '../../../kernel/index.js';
import type { PolicyStore } from '../../application/policy-store.js';
import { governingOf, keyPolicyOf, type GoverningPolicy, type PolicySpec, type StoredPolicy } from '../../domain/policy.js';
import { ownerOf } from '../../domain/resource-key.js';

export class MemoryPolicyStore implements PolicyStore {
  /** By pattern, which is unique. */
  readonly policies = new Map<string, StoredPolicy>();

  constructor(private readonly now: () => Date = () => new Date()) {}

  async put(spec: PolicySpec): Promise<StoredPolicy> {
    const existing = this.policies.get(spec.pattern);
    const at = this.now();
    const stored: StoredPolicy = {
      id: existing?.id ?? PolicyId.create().value,
      pattern: spec.pattern,
      owner: ownerOf(spec.pattern),
      capacity: spec.capacity,
      refillAmount: spec.refillAmount,
      refillPeriodMs: spec.refillPeriodMs,
      returnsOnRelease: spec.returnsOnRelease ?? false,
      horizonMs: spec.horizonMs ?? null,
      createdAt: existing?.createdAt ?? at,
      updatedAt: at,
    };
    this.policies.set(spec.pattern, stored);
    return { ...stored };
  }

  async list(owner: string): Promise<StoredPolicy[]> {
    return [...this.policies.values()]
      .filter((policy) => policy.owner === owner)
      .sort((a, b) => (a.pattern < b.pattern ? -1 : 1))
      .map((policy) => ({ ...policy }));
  }

  async byId(id: string): Promise<StoredPolicy | null> {
    const found = [...this.policies.values()].find((policy) => policy.id === id);
    return found ? { ...found } : null;
  }

  async remove(tenantId: string, pattern: string): Promise<boolean> {
    const found = this.policies.get(pattern);
    if (!found || found.owner !== tenantId) return false;
    this.policies.delete(pattern);
    return true;
  }

  async replace(owner: string, specs: readonly PolicySpec[]): Promise<void> {
    const keep = new Set(specs.map((spec) => spec.pattern));
    for (const [pattern, policy] of this.policies) if (policy.owner === owner && !keep.has(pattern)) this.policies.delete(pattern);
    for (const spec of specs) await this.put(spec);
  }

  async governing(keys: readonly string[]): Promise<Map<string, GoverningPolicy>> {
    const all = [...this.policies.values()];
    const found = new Map<string, GoverningPolicy>();
    for (const key of keys) {
      const policy = governingOf(key, all);
      if (policy) found.set(key, { policyId: policy.id, policy: keyPolicyOf(key, policy) });
    }
    return found;
  }
}

import { Inject, Injectable } from '@nestjs/common';
import { InvariantViolation, NotFound } from '../../kernel/index.js';
import { policyProblems, type PolicySpec, type StoredPolicy } from '../domain/policy.js';
import { DEFAULTS_OWNER, underOwner } from '../domain/resource-key.js';
import { PolicyCache } from './policy-cache.js';
import { POLICY_STORE, type PolicyStore } from './policy-store.js';
import { RateLimiter } from './rate-limiter.js';

export interface ResolvedKey {
  resourceKey: string;
  policy: StoredPolicy | null;
  /** How full the key's bucket is; null with no policy. */
  availableTokens: number | null;
}

/**
 * Rate-limit policies: a tenant's own over this install's defaults, and the
 * deployment config's writes. Every write is checked here and, once it
 * commits, every pod drops what it held for the owner.
 */
@Injectable()
export class Policies {
  constructor(
    @Inject(POLICY_STORE) private readonly store: PolicyStore,
    private readonly cache: PolicyCache,
    private readonly limiter: RateLimiter,
  ) {}

  /** The tenant's own policies, then the defaults it falls back to. */
  async forTenant(tenantId: string): Promise<StoredPolicy[]> {
    const [own, defaults] = await Promise.all([this.store.list(tenantId), this.store.list(DEFAULTS_OWNER)]);
    return [...own, ...defaults];
  }

  /** Which policy a tenant's key resolves to, and how full its bucket is: the same match the limiter makes. */
  async resolve(tenantId: string, key: string): Promise<ResolvedKey> {
    const resourceKey = underOwner(tenantId, key);
    const governing = (await this.store.governing([resourceKey])).get(resourceKey);
    const policy = governing ? await this.store.byId(governing.policyId) : null;
    if (!policy) return { resourceKey, policy: null, availableTokens: null };
    const availableTokens = await this.limiter.available(resourceKey, {
      capacity: policy.capacity,
      refillAmount: policy.refillAmount,
      refillPeriodMs: policy.refillPeriodMs,
      returnsOnRelease: policy.returnsOnRelease,
      horizonMs: 0,
    });
    return { resourceKey, policy, availableTokens };
  }

  /** Writes the tenant's policy for a pattern, under the tenant, replacing one that is there. */
  async putForTenant(tenantId: string, spec: PolicySpec): Promise<StoredPolicy> {
    const stored = await this.store.put(checked({ ...spec, pattern: underOwner(tenantId, spec.pattern) }));
    await this.cache.changed([tenantId]);
    return stored;
  }

  async removeForTenant(tenantId: string, pattern: string): Promise<void> {
    const full = underOwner(tenantId, pattern);
    if (!(await this.store.remove(tenantId, full))) throw new NotFound('policy', full);
    await this.cache.changed([tenantId]);
  }

  /** Makes an owner hold exactly `specs`, each pattern already under it: the deployment config's way of writing policies. */
  async replace(owner: string, specs: readonly PolicySpec[]): Promise<void> {
    await this.store.replace(owner, specs.map(checked));
    await this.cache.changed([owner]);
  }
}

function checked(spec: PolicySpec): PolicySpec {
  const problems = policyProblems(spec);
  if (problems.length > 0) throw new InvariantViolation(`The policy "${spec.pattern}" is invalid: ${problems.join('; ')}.`);
  return spec;
}

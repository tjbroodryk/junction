import type { PolicyLayer, RateLimitPolicy } from '@junction/shared/v1';
import type { StoredPolicy } from '../domain/policy.js';
import { DEFAULTS_OWNER, PLATFORM_OWNER } from '../domain/resource-key.js';

export function policyToWire(policy: StoredPolicy): RateLimitPolicy {
  return {
    id: policy.id,
    pattern: policy.pattern,
    layer: layerOf(policy.owner),
    capacity: policy.capacity,
    refillAmount: policy.refillAmount,
    refillPeriodMs: policy.refillPeriodMs,
    returnsOnRelease: policy.returnsOnRelease,
    horizonMs: policy.horizonMs,
    createdAt: policy.createdAt.toISOString(),
    updatedAt: policy.updatedAt.toISOString(),
  };
}

function layerOf(owner: string): PolicyLayer {
  if (owner === PLATFORM_OWNER) return 'platform';
  return owner === DEFAULTS_OWNER ? 'defaults' : 'tenant';
}

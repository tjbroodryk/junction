import type { GoverningPolicy, PolicySpec, StoredPolicy } from '../domain/policy.js';

/**
 * Rate-limit policies by owner. A store writes what it is given: checking a
 * policy is `Policies`' job, and so is telling the pods it changed.
 */
export interface PolicyStore {
  /** Writes a policy, replacing one with the same pattern. */
  put(spec: PolicySpec): Promise<StoredPolicy>;
  /** The policies of one owner: a tenant's own, `defaults`, or `platform`, by pattern. */
  list(owner: string): Promise<StoredPolicy[]>;
  byId(id: string): Promise<StoredPolicy | null>;
  /** A tenant's own policy; false when it had none of that pattern. */
  remove(tenantId: string, pattern: string): Promise<boolean>;
  /** Makes an owner hold exactly `specs`. */
  replace(owner: string, specs: readonly PolicySpec[]): Promise<void>;
  /** Each key's governing policy, as the take matches it (`governingOf`); a key with none is left out. */
  governing(keys: readonly string[]): Promise<Map<string, GoverningPolicy>>;
}

export const POLICY_STORE = Symbol('PolicyStore');

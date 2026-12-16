import { DEFAULT_HORIZON_MS, type KeyPolicy } from './gcra.js';
import { DEFAULTS_OWNER, DERIVED_SEPARATOR, PLATFORM_OWNER } from './resource-key.js';

/**
 * A policy as written: by the deployment config, the operator, or a test.
 * `KeyPolicy` (gcra.ts) is what it resolves to for one key, defaults filled in.
 */
export interface PolicySpec {
  /** With its owner (`ten_…::llm::*::*::api-call`), except in the deployment config, where its place in the file implies it. */
  pattern: string;
  capacity: number;
  /** Tokens returned per period. 0 for a concurrency key. */
  refillAmount: number;
  refillPeriodMs: number;
  /** A concurrency key: capacity is the most held at once, and `refillAmount` is 0. */
  returnsOnRelease?: boolean;
  /** How far ahead a take may be booked; unset or null for the owner kind's default (`DEFAULT_HORIZON_MS`). */
  horizonMs?: number | null;
}

/** A policy as stored: its pattern carries its owner. */
export interface StoredPolicy {
  id: string;
  pattern: string;
  /** The pattern's owner: a tenant id, `platform` or `defaults`. */
  owner: string;
  capacity: number;
  refillAmount: number;
  refillPeriodMs: number;
  returnsOnRelease: boolean;
  horizonMs: number | null;
  createdAt: Date;
  updatedAt: Date;
}

/** The policy that governs a key, as the take matches it. */
export interface GoverningPolicy {
  policyId: string;
  policy: KeyPolicy;
}

/**
 * What is wrong with a policy; empty when nothing is.
 *
 * `refillAmount` must be positive: a bucket that never refills is a limit
 * that permanently dies the first time it is exhausted, always a typo and
 * invisible until a tenant's traffic stops. A concurrency key is the
 * exception that proves it: its tokens come back on release, so it must not
 * also refill, or "three at once" would quietly become "three plus whatever
 * the clock adds".
 */
export function policyProblems(spec: PolicySpec): string[] {
  const problems: string[] = [];
  if (typeof spec.pattern !== 'string' || spec.pattern.trim().length === 0) {
    problems.push('`pattern` must not be blank');
  } else {
    const owner = spec.pattern.includes(DERIVED_SEPARATOR) ? spec.pattern.slice(0, spec.pattern.indexOf(DERIVED_SEPARATOR)) : '';
    if (!owner || owner.includes('*')) {
      problems.push(`\`pattern\` "${spec.pattern}" must start with a literal owner: a tenant id, \`${DEFAULTS_OWNER}\` or \`${PLATFORM_OWNER}\`, then \`::\``);
    }
  }
  if (!positive(spec.capacity)) problems.push('`capacity` must be a positive number');
  if (spec.returnsOnRelease === true) {
    if (spec.refillAmount !== 0) problems.push('a concurrency key (`returnsOnRelease`) must have a `refillAmount` of 0');
  } else if (!positive(spec.refillAmount)) {
    problems.push('`refillAmount` must be a positive number');
  }
  if (!positive(spec.refillPeriodMs)) problems.push('`refillPeriodMs` must be a positive number');
  const horizonMs = spec.horizonMs ?? null;
  if (horizonMs !== null && (!Number.isInteger(horizonMs) || horizonMs < 0)) problems.push('`horizonMs` must be a whole number of milliseconds, 0 or more');
  return problems;
}

/**
 * The policy among `policies` that governs `key`, as `governingPolicy` in
 * `rate-limit-store.sql.ts` picks it, which is the definition of record:
 * the key's owner's own plus, for a tenant's key, this install's
 * `defaults::…`; most specific wins, measured without the owner; on a tie
 * the tenant's own beats the default, then the pattern in order. A tool
 * queue's key is governed only by a policy written for queues.
 */
export function governingOf(key: string, policies: readonly StoredPolicy[]): StoredPolicy | null {
  const keyOwner = splitOwner(key);
  const queueKey = key.includes('::tool-queue::');
  const asDefault = keyOwner === PLATFORM_OWNER || !key.includes(DERIVED_SEPARATOR) ? null : `${DEFAULTS_OWNER}${key.slice(key.indexOf(DERIVED_SEPARATOR))}`;
  const matches = policies.filter((policy) => {
    if (queueKey && !policy.pattern.includes('::tool-queue::')) return false;
    if (policy.owner === keyOwner && likeMatch(key, policy.pattern)) return true;
    return policy.owner === DEFAULTS_OWNER && asDefault !== null && likeMatch(asDefault, policy.pattern);
  });
  matches.sort(
    (a, b) =>
      specificity(b) - specificity(a) ||
      Number(a.owner === DEFAULTS_OWNER) - Number(b.owner === DEFAULTS_OWNER) ||
      (a.pattern < b.pattern ? -1 : a.pattern > b.pattern ? 1 : 0),
  );
  return matches[0] ?? null;
}

/** What a stored policy is for one key: its own horizon, or its key's owner kind's default. */
export function keyPolicyOf(key: string, policy: StoredPolicy): KeyPolicy {
  return {
    capacity: policy.capacity,
    refillAmount: policy.refillAmount,
    refillPeriodMs: policy.refillPeriodMs,
    returnsOnRelease: policy.returnsOnRelease,
    horizonMs: policy.horizonMs ?? (splitOwner(key) === PLATFORM_OWNER ? DEFAULT_HORIZON_MS.platform : DEFAULT_HORIZON_MS.tenant),
  };
}

function positive(value: unknown): boolean {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/** `split_part(key, '::', 1)`: the whole key when it has no separator. */
function splitOwner(key: string): string {
  const at = key.indexOf(DERIVED_SEPARATOR);
  return at < 0 ? key : key.slice(0, at);
}

/** Literal characters, measured without the owner. */
function specificity(policy: StoredPolicy): number {
  return policy.pattern.replaceAll('*', '').length - policy.owner.length;
}

/** `LIKE` with `*` as its only wildcard: every other character literal. */
function likeMatch(key: string, pattern: string): boolean {
  const parts = pattern.split('*');
  if (parts.length === 1) return key === pattern;
  const first = parts[0] as string;
  const last = parts.at(-1) as string;
  if (!key.startsWith(first) || key.length < first.length + last.length || !key.endsWith(last)) return false;
  let at = first.length;
  const end = key.length - last.length;
  for (const middle of parts.slice(1, -1)) {
    const found = key.indexOf(middle, at);
    if (found < 0 || found + middle.length > end) return false;
    at = found + middle.length;
  }
  return true;
}

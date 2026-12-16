import type { ResourceClaimSpec } from '@junction/shared/v1';
import { callerKey, queueKey, toolKey } from '../../limits/domain/resource-key.js';

/**
 * What a step needs, said before it runs.
 *
 * `meter` is what `estimate` and the reported usage measure. A step reports
 * usage by meter rather than by key, because one call charges the same meter
 * on several keys — input tokens on the tenant's key and on the platform's —
 * and whoever reports should not need to know how keys are scoped.
 *
 * An `estimate` of 0 is report-only: nothing is reserved, the step is
 * admitted while the bucket is not in debt, and what it reports is charged
 * afterwards. That is for costs nobody knows until the call is done.
 */
export interface ResourceClaim {
  key: string;
  meter: string;
  estimate: number;
}

/** What a step used, by meter. A meter left out settles at its claim's estimate. */
export type Usage = Readonly<Record<string, number>>;

/**
 * Claims for keys a caller declared on a tool, a node or a workflow, placed
 * under the run's tenant. The declared key is also the meter a result
 * reports usage under. An estimate left out is one use.
 */
export function declaredClaims(tenantId: string, specs: readonly ResourceClaimSpec[] | undefined): ResourceClaim[] {
  return (specs ?? []).map((spec) => ({ key: callerKey(tenantId, spec.key), meter: spec.key, estimate: spec.estimate ?? 1 }));
}

/** The meter a tool's own key counts calls in. A caller key has one colon, so it never collides. */
export const TOOL_INVOCATION_METER = 'invocation';

/** The meter a tool queue's key counts calls in flight in. */
export const QUEUE_IN_FLIGHT_METER = 'in-flight';

/**
 * What one call of a tool claims: one on the tool's own key
 * (`<tenant>::tool::<name>::invocation`), so any tool can be limited by a
 * policy without its definition declaring anything; one on its queue's key
 * when it goes to a queue (`<tenant>::tool-queue::<queue>::in-flight`), the
 * queue's `maxConcurrency`; plus whatever it does declare. A key with no
 * policy over it costs nothing.
 */
export function toolResourceClaims(tenantId: string, tool: { name: string; resources?: readonly ResourceClaimSpec[] }, queue: string | null = null): ResourceClaim[] {
  return [
    { key: toolKey(tenantId, tool.name), meter: TOOL_INVOCATION_METER, estimate: 1 },
    ...(queue ? [{ key: queueKey(tenantId, queue), meter: QUEUE_IN_FLIGHT_METER, estimate: 1 }] : []),
    ...declaredClaims(tenantId, tool.resources),
  ];
}

/** One claim per key, estimates summed: several calls in one step take one reservation. */
export function mergeClaims(claims: readonly ResourceClaim[]): ResourceClaim[] {
  const byKey = new Map<string, ResourceClaim>();
  for (const claim of claims) {
    const seen = byKey.get(claim.key);
    byKey.set(claim.key, seen ? { ...seen, estimate: seen.estimate + claim.estimate } : { ...claim });
  }
  return [...byKey.values()];
}

/**
 * Usage a caller reported against what the tool declared. Only declared
 * meters, as non-negative numbers: a meter the tool never claimed has no key
 * to charge, and accepting it silently would hide a typo until the bill.
 */
export function reportedUsage(claims: readonly ResourceClaim[], usage: unknown): { usage: Usage | null; problem: string | null } {
  if (usage === undefined || usage === null) return { usage: null, problem: null };
  if (typeof usage !== 'object' || Array.isArray(usage)) return { usage: null, problem: '`usage` must be an object of meter → amount.' };
  const meters = new Set(claims.map((claim) => claim.meter));
  const out: Record<string, number> = {};
  for (const [meter, amount] of Object.entries(usage)) {
    if (!meters.has(meter)) {
      const declared = [...meters].join(', ') || 'none';
      return { usage: null, problem: `\`usage.${meter}\` is not a resource this tool declared (declared: ${declared}).` };
    }
    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0) {
      return { usage: null, problem: `\`usage.${meter}\` must be a non-negative number.` };
    }
    out[meter] = amount;
  }
  return { usage: out, problem: null };
}

/** Per-key amounts for the limiter's settle. */
export function usageByKey(claims: readonly ResourceClaim[], usage: Usage | null): Record<string, number> {
  return Object.fromEntries(claims.map((claim) => [claim.key, usage?.[claim.meter] ?? claim.estimate]));
}

const USAGE = Symbol('usage');

/**
 * Attaches usage to an error a step throws, for a failure that still used
 * capacity: a model stream that died halfway was billed for what it sent.
 * An error without it refunds the step's reservation.
 */
export function withUsage<E extends object>(error: E, usage: Usage): E {
  return Object.assign(error, { [USAGE]: usage });
}

export function usageOf(error: unknown): Usage | null {
  if (typeof error !== 'object' || error === null || !(USAGE in error)) return null;
  return (error as { [USAGE]: Usage })[USAGE];
}

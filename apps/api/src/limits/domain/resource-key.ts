import { InvariantViolation } from '../../kernel/index.js';

/**
 * Every key is global and starts with its owner: whose capacity it is.
 *
 * - `<tenant id>::…` is that tenant's own: `acme::llm::anthropic::claude-sonnet-5-5::input-tokens`,
 *   `acme::user:u_42`.
 * - `platform::…` is capacity tenants share, such as the provider limits
 *   of the platform's own credentials. Two tenants charging it draw on one bucket.
 *
 * Under an owner, derived keys (built here from a model or a tool) use `::`
 * and a caller-supplied key is `namespace:value` with exactly one colon, so a
 * caller structurally cannot write a key that shadows a derived one. That is
 * a security property: otherwise a tenant could name its own key
 * `llm::anthropic::…`, attach a generous policy, and write its own spending
 * limit. `llm` and `tool` are reserved on top of that. The owner itself is
 * never the caller's to choose: `callerKey` puts it under the caller's tenant.
 */
const RESERVED_NAMESPACES = new Set(['llm', 'tool']);

export const PLATFORM_OWNER = 'platform';

/**
 * Not a key's owner but a policy's: `defaults::llm::*::*::api-call` is this
 * install's default for every tenant's `<tenant id>::llm::*::*::api-call`.
 * Each tenant still has its own bucket; the policy is shared, not the
 * capacity. A policy written for one tenant beats a default with an equally
 * specific pattern. `defaults` is reserved, so no tenant is ever called it.
 */
export const DEFAULTS_OWNER = 'defaults';

/**
 * `namespace:value` — exactly one colon.
 *
 * The namespace is lower-kebab and at most 32 characters; the value is
 * generous, because it is the caller's own vocabulary — a repository name, a
 * customer id, an endpoint.
 */
const CALLER_KEY = /^[a-z][a-z0-9-]{0,31}:[A-Za-z0-9._-]{1,128}$/;

export const DERIVED_SEPARATOR = '::';

/** What a take is for. On the span and on the one safe metric label. */
export enum LimitSurface {
  /** A model call. */
  Llm = 'llm',
  /** A tool call — the unusual half, and the reason junction can defer. */
  Tool = 'tool',
}

/**
 * The parts of a model call a policy can be written against.
 *
 * Separate keys rather than one, because they are separately meaningful: a
 * tenant that wants to cap spend caps output tokens, and one that wants to cap
 * *load* caps api-calls, and conflating them makes neither expressible.
 */
export enum LlmResource {
  ApiCall = 'api-call',
  InputTokens = 'input-tokens',
  OutputTokens = 'output-tokens',
  CacheReadInputTokens = 'cache-read-input-tokens',
  CacheWriteInputTokens = 'cache-write-input-tokens',
}

/**
 * A model-call key.
 *
 * Built from junction's own `modelId`, never the provider's
 * `externalModelId` — so a policy survives the provider re-dating its
 * snapshot, which they do without warning and which would otherwise silently
 * drop a tenant back to their catch-all policy.
 */
export function llmKey(owner: string, provider: string, modelId: string, resource: LlmResource): string {
  return [owner, 'llm', provider, modelId, resource].join(DERIVED_SEPARATOR);
}

/** A tool-dispatch key. Taken before the call is ever shown to the caller. */
export function toolKey(owner: string, toolName: string): string {
  return [owner, 'tool', toolName, 'invocation'].join(DERIVED_SEPARATOR);
}

/**
 * A tool queue's calls in flight: offered to its workers and not yet
 * resolved. Its policy, a concurrency key, is the queue's `maxConcurrency`;
 * a queue without one has no policy and no bound.
 */
export function queueKey(owner: string, queue: string): string {
  return [owner, 'tool-queue', queue, 'in-flight'].join(DERIVED_SEPARATOR);
}

/** A key a caller declared, placed under the caller's own tenant. */
export function callerKey(tenantId: string, key: string): string {
  return [tenantId, assertCallerKey(key)].join(DERIVED_SEPARATOR);
}

/** What follows the owner in a key junction derives: `<owner>::llm::…`, `<owner>::tool::…`. */
const DERIVED_NAMESPACES = new Set(['llm', 'tool', 'tool-queue']);

/**
 * Whether a pattern written without its owner names one anyway:
 * `acme::llm::…` or `platform::…`, where `llm::…` and `github:api` do not.
 * A tenant is any label, so anything leading a `::` that is not a derived
 * namespace is taken for an owner.
 */
export function namesAnOwner(pattern: string): boolean {
  const trimmed = pattern.trim();
  return trimmed.includes(DERIVED_SEPARATOR) && !DERIVED_NAMESPACES.has(ownerOf(trimmed));
}

/** A tenant's key or pattern under the tenant; one that already names an owner must name this tenant. */
export function underOwner(tenantId: string, pattern: string): string {
  const trimmed = pattern.trim();
  const prefix = `${tenantId}${DERIVED_SEPARATOR}`;
  if (trimmed.startsWith(prefix)) return trimmed;
  if (namesAnOwner(trimmed)) {
    throw new InvariantViolation(`"${pattern}" is owned by "${ownerOf(trimmed)}"; a tenant's policy is written under its own.`);
  }
  return `${prefix}${trimmed}`;
}

/** The owner a key or a pattern belongs to: a tenant id, `platform`, or (a pattern) `defaults`. */
export function ownerOf(key: string): string {
  return key.slice(0, key.indexOf(DERIVED_SEPARATOR));
}

/** `tenant` or `platform`: the one thing about a key closed enough to be a metric label. */
export function ownerKind(key: string): 'tenant' | 'platform' {
  return ownerOf(key) === PLATFORM_OWNER ? 'platform' : 'tenant';
}

/**
 * Validates a key a caller attached to a tool definition or a request.
 *
 * Throws rather than returning a boolean because there is nothing sensible to
 * do with a bad key except refuse it, and a caller who typed one needs to know
 * which of the two rules they broke.
 */
export function assertCallerKey(key: string): string {
  const problem = callerKeyProblem(key);
  if (problem) throw new InvariantViolation(problem);
  return key;
}

/** Which of the two rules a caller's key breaks, or null when it breaks neither. */
export function callerKeyProblem(key: string): string | null {
  if (!CALLER_KEY.test(key)) {
    return `"${key}" is not a usable rate-limit key. Use \`namespace:value\` — exactly one colon, lower-kebab namespace, e.g. \`github:api\` or \`customer:acme\`.`;
  }
  const namespace = key.slice(0, key.indexOf(':'));
  return RESERVED_NAMESPACES.has(namespace) ? `"${namespace}" is reserved for keys junction derives itself. Pick another namespace.` : null;
}

/** True for a key junction built, which is what a policy resolver may trust. */
export function isDerivedKey(key: string): boolean {
  return key.slice(key.indexOf(DERIVED_SEPARATOR) + DERIVED_SEPARATOR.length).includes(DERIVED_SEPARATOR);
}

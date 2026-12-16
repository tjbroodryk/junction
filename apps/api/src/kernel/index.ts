/**
 * The thin kernel: what every context in this service agrees on.
 *
 * Copied from a sibling service rather than extracted into a package, and the
 * reason is worth stating because it looks like duplication. These types agree
 * by coincidence, not by contract — two services both having a `ValueObject`
 * does not mean either may change it on the other's behalf — and extracting
 * `SecretRef` would drag `ValueObject` → `InvariantViolation` behind it, which is
 * a shared dependency on the shape of a domain rather than on a capability.
 *
 * Roughly 250 lines. If it grows much past that, something that belongs to one
 * context has been put here.
 */
export * from './callback-signature.js';
export * from './canonical-json.js';
export * from './clock.js';
export * from './concurrently.js';
export * from './domain-error.js';
export * from './identifier.js';
export * from './pod.js';
export * from './secret-ref.vo.js';
export * from './value-object.js';

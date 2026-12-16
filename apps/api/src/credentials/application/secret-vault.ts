import type { SecretKey, SecretRef } from '../../kernel/index.js';

/**
 * Somewhere to keep the things that must not be in our database.
 *
 * The rule this exists to enforce is one sentence: a secret goes to the vault
 * and a pointer comes back, and the pointer is what we store. A dump of
 * `junction` then contains nothing anyone can spend — every credential's
 * secret is a `SecretRef` naming a record somewhere else.
 *
 * Deliberately three methods and no more. A vault that could list, search or
 * enumerate would be a vault whose blast radius is "every tenant's key", and
 * none of those are things this product needs — it always knows which secret
 * it wants, because it stored the pointer to it.
 *
 * `put` is an upsert on `key`, not an append. That is what makes the write safe
 * to retry: a credential registration that stores the key and then fails to
 * commit can simply be attempted again, landing on the same record rather than
 * leaving the first one orphaned.
 *
 * `read` returning null is ordinary rather than exceptional. A secret can be
 * deleted out from under a pointer — by an operator, by a retention policy, by
 * another environment — and the honest answer to "what is behind this pointer"
 * is then "nothing", not an exception every caller has to know to catch.
 */
export interface SecretVault {
  /** Stores a value under a key, replacing whatever that key held before. */
  put(key: SecretKey, value: string): Promise<SecretRef>;

  /** The value behind a pointer, or null if there is nothing there any more. */
  read(ref: SecretRef): Promise<string | null>;

  /** Removes it. Idempotent: forgetting what is already gone is not an error. */
  forget(ref: SecretRef): Promise<void>;
}

export const SECRET_VAULT = Symbol('SecretVault');

import { InvariantViolation } from './domain-error.js';
import { ValueObject } from './value-object.js';

/** Which vault a pointer refers to. A closed set, so a row cannot be orphaned. */
export enum SecretVaultProvider {
  /** Development and tests. Holds secrets in the process and forgets them. */
  Memory = 'memory',
  /** Encrypted rows in Postgres, under a local master key or AWS KMS. */
  Postgres = 'postgres',
}

/**
 * A pointer to a secret, which is the only form a tenant's credential is
 * ever stored in.
 *
 * The rule this exists to enforce is one sentence: **a secret goes to the
 * vault and a pointer comes back, and the pointer is what we store.** A dump
 * of `junction` then contains nothing anyone can spend — every credential's
 * secret is a `SecretRef` naming a record somewhere else, and reading it
 * takes a credential our database does not hold.
 *
 * Three fields because a pointer has to survive the vault being reconfigured:
 * `vault` says which implementation wrote it, `name` is the logical key we
 * chose, and `vaultId` is whatever the vault handed back. Reading uses the
 * vault's id where there is one and the name otherwise, so a vault that mints
 * its own ids and one that does not are both addressable.
 */
export class SecretRef extends ValueObject {
  readonly vault: SecretVaultProvider;
  readonly name: string;
  readonly vaultId: string | null;

  private constructor(vault: SecretVaultProvider, name: string, vaultId: string | null) {
    super();
    this.vault = vault;
    this.name = name;
    this.vaultId = vaultId;
    this.seal();
  }

  static create(input: {
    vault: SecretVaultProvider;
    name: string;
    vaultId?: string | null;
  }): SecretRef {
    const name = input.name.trim();
    if (name.length === 0) throw new InvariantViolation('secretRef.name must not be blank');
    return new SecretRef(input.vault, name, input.vaultId ?? null);
  }
}

/**
 * The logical name a secret is stored under.
 *
 * Derived rather than chosen, so that `put` is an idempotent upsert: a
 * credential registration that stores the key and then fails to commit can
 * simply be attempted again, landing on the same vault record rather than
 * leaving the first one orphaned.
 */
export type SecretKey = string;

/** A tenant's credential, or with no tenant the platform's. */
export function credentialSecretKey(tenantId: string | null, name: string): SecretKey {
  return tenantId ? `tenant/${tenantId}/credential/${name}` : `platform/credential/${name}`;
}

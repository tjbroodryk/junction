import type { CredentialFields, StoredCredential } from '../domain/credential.js';

/** Credentials as stored; their keys are the vault's. */
export interface CredentialStore {
  /** Registers it under its name, replacing the one there and marking it rotated. */
  upsert(owner: string | null, name: string, fields: CredentialFields): Promise<StoredCredential>;
  /** One owner's, by name; null for the platform's. */
  list(owner: string | null): Promise<StoredCredential[]>;
  /** The one removed, so its key can be forgotten; null when there was none. */
  remove(owner: string | null, name: string): Promise<StoredCredential | null>;
  /** The enabled credentials called `name` a call for the tenant could use: its own and the platform's. */
  candidates(tenantId: string, name: string): Promise<StoredCredential[]>;
}

export const CREDENTIAL_STORE = Symbol('CredentialStore');

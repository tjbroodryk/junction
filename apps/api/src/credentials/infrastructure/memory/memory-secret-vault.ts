import { Injectable } from '@nestjs/common';
import { SecretRef, SecretVaultProvider, type SecretKey } from '../../../kernel/index.js';
import type { SecretVault } from '../../application/secret-vault.js';

/**
 * The vault without a vault.
 *
 * What it is honestly good for: tests, and a single-pod development run
 * where the alternative is standing up a secret manager to try one API call.
 * What it is not is a vault — nothing here survives the pod, and two
 * replicas do not see each other's writes, so an install running on this is
 * one where a tenant's credential vanishes on the next restart.
 *
 * `JUNCTION_VAULT` decides which implementation is bound, and the config
 * refuses this one in production rather than letting the default be the
 * dangerous half.
 */
@Injectable()
export class MemorySecretVault implements SecretVault {
  private readonly secrets = new Map<string, string>();

  async put(key: SecretKey, value: string): Promise<SecretRef> {
    this.secrets.set(key, value);
    return SecretRef.create({ vault: SecretVaultProvider.Memory, name: key });
  }

  async read(ref: SecretRef): Promise<string | null> {
    return this.secrets.get(ref.vaultId ?? ref.name) ?? null;
  }

  async forget(ref: SecretRef): Promise<void> {
    this.secrets.delete(ref.vaultId ?? ref.name);
  }

  /** What a test asserts against. Not part of the port. */
  get size(): number {
    return this.secrets.size;
  }
}

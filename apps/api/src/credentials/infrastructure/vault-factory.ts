import type { VaultConfig } from '../../config.js';
import type { UnitOfWork } from '../../database/unit-of-work.js';
import type { SecretCipher } from '../application/secret-cipher.js';
import type { SecretVault } from '../application/secret-vault.js';
import { MemorySecretVault } from './memory/memory-secret-vault.js';
import { KmsCipher, awsKms } from './kms-cipher.js';
import { LocalCipher } from './local-cipher.js';
import { PostgresSecretVault } from './postgres/postgres-secret-vault.js';

/**
 * The vault this install is configured for. The other cipher, when it is
 * also configured, is kept for reading, which is how an install moves
 * between a local key and KMS without re-entering every secret.
 */
export async function vaultFor(config: VaultConfig, uow: UnitOfWork): Promise<SecretVault> {
  if (config.kind === 'memory') return new MemorySecretVault();

  const local: SecretCipher | null = config.localKey ? new LocalCipher(config.localKey, config.previousLocalKeys) : null;
  const kms: SecretCipher | null = config.kmsKeyId ? new KmsCipher(await awsKms(), config.kmsKeyId) : null;
  const writer = config.kind === 'kms' ? kms : local;
  if (!writer) throw new Error(`JUNCTION_VAULT=${config.kind} is missing its key.`);
  const readers = [local, kms].filter((cipher): cipher is SecretCipher => cipher !== null && cipher !== writer);
  return new PostgresSecretVault(uow, writer, readers);
}

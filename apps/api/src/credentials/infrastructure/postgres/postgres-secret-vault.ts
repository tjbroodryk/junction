import { eq, sql } from 'drizzle-orm';
import type { UnitOfWork } from '../../../database/unit-of-work.js';
import { SecretRef, SecretVaultProvider, type SecretKey } from '../../../kernel/index.js';
import type { Sealed, SecretCipher } from '../../application/secret-cipher.js';
import type { SecretVault } from '../../application/secret-vault.js';
import { secret } from './schema.js';

/**
 * Secrets as sealed rows in Postgres. Writes go through the configured
 * cipher; reads use whichever cipher sealed the row, so moving a deployment
 * from a local key to KMS leaves old rows readable for as long as the local
 * key is still configured, and each is re-sealed under KMS the next time it
 * is written.
 */
export class PostgresSecretVault implements SecretVault {
  private readonly ciphers = new Map<Sealed['cipher'], SecretCipher>();

  constructor(
    private readonly uow: UnitOfWork,
    private readonly writer: SecretCipher,
    readers: SecretCipher[] = [],
  ) {
    for (const cipher of [writer, ...readers]) this.ciphers.set(cipher.kind, cipher);
  }

  async put(key: SecretKey, value: string): Promise<SecretRef> {
    const sealed = await this.writer.seal(value, key);
    const row = {
      cipher: sealed.cipher,
      keyId: sealed.keyId,
      wrappedKey: sealed.wrappedKey?.toString('base64') ?? null,
      payload: sealed.payload.toString('base64'),
    };
    await this.uow.queryable
      .insert(secret)
      .values({ key, ...row })
      .onConflictDoUpdate({ target: secret.key, set: { ...row, updatedAt: sql`now()` } });
    return SecretRef.create({ vault: SecretVaultProvider.Postgres, name: key });
  }

  async read(ref: SecretRef): Promise<string | null> {
    const key = ref.vaultId ?? ref.name;
    const [row] = await this.uow.queryable.select().from(secret).where(eq(secret.key, key)).limit(1);
    if (!row) return null;
    const cipher = this.ciphers.get(row.cipher as Sealed['cipher']);
    if (!cipher) throw new Error(`Secret ${key} was sealed with ${row.cipher}, which this install is not configured for.`);
    return cipher.open(
      {
        cipher: row.cipher as Sealed['cipher'],
        keyId: row.keyId,
        wrappedKey: row.wrappedKey ? Buffer.from(row.wrappedKey, 'base64') : null,
        payload: Buffer.from(row.payload, 'base64'),
      },
      key,
    );
  }

  async forget(ref: SecretRef): Promise<void> {
    await this.uow.queryable.delete(secret).where(eq(secret.key, ref.vaultId ?? ref.name));
  }
}

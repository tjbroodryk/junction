import { createHash } from 'node:crypto';
import type { Sealed, SecretCipher } from '../application/secret-cipher.js';
import { aesGcmOpen, aesGcmSeal } from './aes-gcm.js';

/**
 * AES-256-GCM under a master key from the environment
 * (`JUNCTION_VAULT_KEY`, 32 bytes, base64). The key never touches the
 * database; a dump holds ciphertext and the key's fingerprint.
 *
 * Older keys can be kept for reading (`JUNCTION_VAULT_KEY_PREVIOUS`, comma
 * separated) while secrets are re-sealed under the new one.
 */
export class LocalCipher implements SecretCipher {
  readonly kind = 'local' as const;
  private readonly current: { id: string; key: Buffer };
  private readonly byId = new Map<string, Buffer>();

  constructor(currentKey: string, previousKeys: string[] = []) {
    this.current = keyFrom(currentKey);
    for (const raw of [currentKey, ...previousKeys]) {
      const { id, key } = keyFrom(raw);
      this.byId.set(id, key);
    }
  }

  async seal(plaintext: string, context: string): Promise<Sealed> {
    return { cipher: 'local', keyId: this.current.id, wrappedKey: null, payload: aesGcmSeal(this.current.key, plaintext, context) };
  }

  async open(sealed: Sealed, context: string): Promise<string> {
    const key = this.byId.get(sealed.keyId);
    if (!key) throw new Error(`The secret was sealed under local key ${sealed.keyId}, which this install does not have.`);
    return aesGcmOpen(key, sealed.payload, context);
  }
}

function keyFrom(raw: string): { id: string; key: Buffer } {
  const key = Buffer.from(raw.trim(), 'base64');
  if (key.length !== 32) throw new Error('A vault key is 32 bytes, base64-encoded: `openssl rand -base64 32`.');
  return { id: createHash('sha256').update(key).digest('hex').slice(0, 16), key };
}

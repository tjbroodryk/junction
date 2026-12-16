import type { Sealed, SecretCipher } from '../application/secret-cipher.js';
import { aesGcmOpen, aesGcmSeal } from './aes-gcm.js';

/** The two KMS calls envelope encryption needs. The AWS SDK client in production, a fake in tests. */
export interface KmsApi {
  generateDataKey(input: { keyId: string; context: Record<string, string> }): Promise<{ plaintext: Uint8Array; wrapped: Uint8Array; keyId: string }>;
  decrypt(input: { wrapped: Uint8Array; context: Record<string, string> }): Promise<{ plaintext: Uint8Array }>;
}

/** How long an unwrapped data key is kept, so a model call is not a KMS call. */
const DATA_KEY_TTL_MS = 5 * 60_000;
const DATA_KEY_CACHE_SIZE = 1_000;

/**
 * Envelope encryption under an AWS KMS key (`JUNCTION_KMS_KEY_ID`). Each
 * secret gets its own data key from KMS; the secret is sealed locally with
 * it, and only the KMS-wrapped data key is stored. Opening one needs KMS to
 * agree, under the same encryption context, so the database alone, or a row
 * moved onto another secret, opens nothing.
 *
 * Unwrapped data keys are cached for a few minutes: credentials are read on
 * every model call, and a KMS round trip each time would be latency and a
 * bill for nothing.
 */
export class KmsCipher implements SecretCipher {
  readonly kind = 'kms' as const;
  private readonly cache = new Map<string, { key: Buffer; until: number }>();

  constructor(
    private readonly kms: KmsApi,
    private readonly keyId: string,
    private readonly now: () => number = Date.now,
  ) {}

  async seal(plaintext: string, context: string): Promise<Sealed> {
    const dataKey = await this.kms.generateDataKey({ keyId: this.keyId, context: { secret: context } });
    const key = Buffer.from(dataKey.plaintext);
    try {
      return { cipher: 'kms', keyId: dataKey.keyId, wrappedKey: Buffer.from(dataKey.wrapped), payload: aesGcmSeal(key, plaintext, context) };
    } finally {
      key.fill(0);
    }
  }

  async open(sealed: Sealed, context: string): Promise<string> {
    if (!sealed.wrappedKey) throw new Error('A KMS-sealed secret has no wrapped data key.');
    return aesGcmOpen(await this.dataKey(sealed.wrappedKey, context), sealed.payload, context);
  }

  private async dataKey(wrapped: Buffer, context: string): Promise<Buffer> {
    const id = `${context}\u0000${wrapped.toString('base64')}`;
    const cached = this.cache.get(id);
    if (cached && cached.until > this.now()) return cached.key;

    const { plaintext } = await this.kms.decrypt({ wrapped, context: { secret: context } });
    const key = Buffer.from(plaintext);
    if (this.cache.size >= DATA_KEY_CACHE_SIZE) this.cache.delete(this.cache.keys().next().value as string);
    this.cache.set(id, { key, until: this.now() + DATA_KEY_TTL_MS });
    return key;
  }
}

/** The AWS SDK behind `KmsApi`, loaded only when an install uses KMS. Region and credentials come from the usual AWS environment. */
export async function awsKms(): Promise<KmsApi> {
  const { KMSClient, GenerateDataKeyCommand, DecryptCommand } = await import('@aws-sdk/client-kms');
  const client = new KMSClient({});
  return {
    async generateDataKey({ keyId, context }) {
      const out = await client.send(new GenerateDataKeyCommand({ KeyId: keyId, KeySpec: 'AES_256', EncryptionContext: context }));
      if (!out.Plaintext || !out.CiphertextBlob) throw new Error('KMS returned no data key.');
      return { plaintext: out.Plaintext, wrapped: out.CiphertextBlob, keyId: out.KeyId ?? keyId };
    },
    async decrypt({ wrapped, context }) {
      const out = await client.send(new DecryptCommand({ CiphertextBlob: wrapped, EncryptionContext: context }));
      if (!out.Plaintext) throw new Error('KMS returned no plaintext.');
      return { plaintext: out.Plaintext };
    },
  };
}

import { describe, expect, test } from 'bun:test';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { KmsCipher, type KmsApi } from '../../src/credentials/infrastructure/kms-cipher.js';
import { LocalCipher } from '../../src/credentials/infrastructure/local-cipher.js';

const key = () => randomBytes(32).toString('base64');

/** KMS as far as envelope encryption can tell: data keys wrapped under a master key, the context checked on unwrap. */
function fakeKms(): KmsApi & { decrypts: number } {
  const master = randomBytes(32);
  const kms = {
    decrypts: 0,
    async generateDataKey({ context }: { keyId: string; context: Record<string, string> }) {
      const plaintext = randomBytes(32);
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', master, iv);
      cipher.setAAD(Buffer.from(JSON.stringify(context)));
      const wrapped = Buffer.concat([iv, cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
      return { plaintext, wrapped, keyId: 'arn:aws:kms:test:key/1' };
    },
    async decrypt({ wrapped, context }: { wrapped: Uint8Array; context: Record<string, string> }) {
      kms.decrypts += 1;
      const bytes = Buffer.from(wrapped);
      const decipher = createDecipheriv('aes-256-gcm', master, bytes.subarray(0, 12));
      decipher.setAAD(Buffer.from(JSON.stringify(context)));
      decipher.setAuthTag(bytes.subarray(bytes.length - 16));
      return { plaintext: Buffer.concat([decipher.update(bytes.subarray(12, bytes.length - 16)), decipher.final()]) };
    },
  };
  return kms;
}

describe('the local cipher', () => {
  test('opens what it sealed, and nothing sealed for another secret', async () => {
    const cipher = new LocalCipher(key());
    const sealed = await cipher.seal('sk-ant-123', 'tenant/a/provider/anthropic');
    expect(sealed.payload.toString('utf8')).not.toContain('sk-ant-123');
    expect(await cipher.open(sealed, 'tenant/a/provider/anthropic')).toBe('sk-ant-123');
    await expect(cipher.open(sealed, 'tenant/b/provider/anthropic')).rejects.toThrow();
  });

  test('a rotated key still reads what the previous one sealed', async () => {
    const old = key();
    const sealed = await new LocalCipher(old).seal('v', 'k');
    expect(await new LocalCipher(key(), [old]).open(sealed, 'k')).toBe('v');
    await expect(new LocalCipher(key()).open(sealed, 'k')).rejects.toThrow('does not have');
  });

  test('refuses a key that is not 32 bytes', () => {
    expect(() => new LocalCipher(Buffer.from('short').toString('base64'))).toThrow('32 bytes');
  });
});

describe('the KMS cipher', () => {
  test('seals under a data key KMS wraps, and keeps the unwrapped key for a while', async () => {
    const kms = fakeKms();
    let now = 0;
    const cipher = new KmsCipher(kms, 'alias/junction', () => now);
    const sealed = await cipher.seal('sk-ant-123', 'tenant/a/provider/anthropic');
    expect(sealed.wrappedKey).not.toBeNull();

    expect(await cipher.open(sealed, 'tenant/a/provider/anthropic')).toBe('sk-ant-123');
    expect(await cipher.open(sealed, 'tenant/a/provider/anthropic')).toBe('sk-ant-123');
    expect(kms.decrypts).toBe(1);
    now += 10 * 60_000;
    await cipher.open(sealed, 'tenant/a/provider/anthropic');
    expect(kms.decrypts).toBe(2);
  });

  test('a payload moved onto another secret does not open', async () => {
    const cipher = new KmsCipher(fakeKms(), 'alias/junction');
    const sealed = await cipher.seal('sk-ant-123', 'tenant/a/provider/anthropic');
    await expect(cipher.open(sealed, 'tenant/b/provider/anthropic')).rejects.toThrow();
  });
});

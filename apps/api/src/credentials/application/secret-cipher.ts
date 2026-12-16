/**
 * What a secret looks like once encrypted. `cipher` names who can open it,
 * so a row written under one cipher stays readable after the deployment
 * moves to another, as long as the old one is still configured.
 */
export interface Sealed {
  cipher: 'local' | 'kms';
  /** Which master key: a local key's fingerprint, or the KMS key id. */
  keyId: string;
  /** For `kms`: the data key, encrypted by KMS. Null for `local`. */
  wrappedKey: Buffer | null;
  /** iv (12 bytes) ‖ ciphertext ‖ GCM tag (16 bytes). */
  payload: Buffer;
}

/**
 * Encrypts and decrypts one secret. `context` is bound in as additional
 * authenticated data (and as the KMS encryption context), so a ciphertext
 * copied onto another secret's row fails to open rather than handing back
 * the wrong tenant's key.
 */
export interface SecretCipher {
  readonly kind: Sealed['cipher'];
  seal(plaintext: string, context: string): Promise<Sealed>;
  open(sealed: Sealed, context: string): Promise<string>;
}

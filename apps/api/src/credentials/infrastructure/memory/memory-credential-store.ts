import type { CredentialStore } from '../../application/credential-store.js';
import type { CredentialFields, StoredCredential } from '../../domain/credential.js';

export class MemoryCredentialStore implements CredentialStore {
  /** By owner and name. */
  readonly credentials = new Map<string, StoredCredential>();

  constructor(private readonly now: () => Date = () => new Date()) {}

  async upsert(owner: string | null, name: string, fields: CredentialFields): Promise<StoredCredential> {
    const existing = this.credentials.get(keyOf(owner, name));
    const stored: StoredCredential = {
      id: existing?.id ?? `cred_${crypto.randomUUID().replaceAll('-', '')}`,
      tenantId: owner,
      name,
      ...fields,
      verifiedAt: existing?.verifiedAt ?? null,
      lastError: null,
      rotatedAt: existing ? this.now() : null,
      disabledAt: null,
      createdAt: existing?.createdAt ?? this.now(),
    };
    this.credentials.set(keyOf(owner, name), stored);
    return { ...stored };
  }

  async list(owner: string | null): Promise<StoredCredential[]> {
    return [...this.credentials.values()]
      .filter((credential) => credential.tenantId === owner)
      .sort((a, b) => (a.name < b.name ? -1 : 1))
      .map((credential) => ({ ...credential }));
  }

  async remove(owner: string | null, name: string): Promise<StoredCredential | null> {
    const found = this.credentials.get(keyOf(owner, name));
    if (!found) return null;
    this.credentials.delete(keyOf(owner, name));
    return found;
  }

  async candidates(tenantId: string, name: string): Promise<StoredCredential[]> {
    return [this.credentials.get(keyOf(tenantId, name)), this.credentials.get(keyOf(null, name))].filter(
      (credential): credential is StoredCredential => credential !== undefined && credential.disabledAt === null,
    );
  }
}

function keyOf(owner: string | null, name: string): string {
  return `${owner ?? ''}\u0000${name}`;
}

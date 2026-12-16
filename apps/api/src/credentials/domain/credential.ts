import type { BedrockAuth, Provider } from '@junction/shared/v1';

/** Where a credential's key comes from: the vault, or the credential lookup it names, per call. */
export type KeySource = 'vault' | 'callback';

/** What a credential says, apart from who owns it and what it is called. */
export interface CredentialFields {
  provider: Provider;
  source: KeySource;
  /** The lookup a `callback` credential asks. */
  sourceName: string | null;
  /** Where a `vault` credential's key is; null for one with no secret (a Bedrock role). */
  secretVault: string | null;
  secretName: string | null;
  secretVaultId: string | null;
  baseUrl: string | null;
  azureResource: string | null;
  apiVersion: string | null;
  headers: Record<string, string>;
  aws: BedrockAuth | null;
}

/** A credential by name: a tenant's own (`tenantId`) or the platform's (null). */
export interface StoredCredential extends CredentialFields {
  id: string;
  tenantId: string | null;
  name: string;
  verifiedAt: Date | null;
  lastError: string | null;
  rotatedAt: Date | null;
  disabledAt: Date | null;
  createdAt: Date;
}

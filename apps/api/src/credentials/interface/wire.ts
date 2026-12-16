import type { ProviderCredential } from '@junction/shared/v1';
import type { StoredCredential } from '../domain/credential.js';

/** Everything about a credential but its key, which never comes back. */
export function credentialToWire(credential: StoredCredential): ProviderCredential {
  return {
    id: credential.id,
    name: credential.name,
    provider: credential.provider,
    baseUrl: credential.baseUrl,
    azureResource: credential.azureResource,
    apiVersion: credential.apiVersion,
    aws: credential.aws,
    from: credential.sourceName,
    verifiedAt: credential.verifiedAt?.toISOString() ?? null,
    lastError: credential.lastError,
    rotatedAt: credential.rotatedAt?.toISOString() ?? null,
    disabledAt: credential.disabledAt?.toISOString() ?? null,
    createdAt: credential.createdAt.toISOString(),
  };
}

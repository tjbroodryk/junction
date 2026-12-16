import type { CredentialLookupRequest } from '@junction/shared/v1';

/** A key as a lookup gave it, and whether this call found it in memory rather than asking. */
export interface LookedUpKey {
  apiKey: string;
  payer: 'tenant' | 'platform';
  headers: Record<string, string>;
  /** Kept from an earlier answer. A provider refusing a kept key is worth asking again for; refusing a fresh one is not. */
  cached: boolean;
}

/** The credential lookups the deployment config defines, asked for a key per call. */
export interface CredentialCallbacks {
  key(lookup: string, request: CredentialLookupRequest): Promise<LookedUpKey>;
  /** Drops a kept key, for one the provider refused. */
  forget(lookup: string, tenantId: string, credential: string): void;
}

export const CALLBACK_CREDENTIALS = Symbol('CallbackCredentials');

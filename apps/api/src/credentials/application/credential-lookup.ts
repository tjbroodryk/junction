import type { Provider } from '@junction/shared/v1';
import { MissingProviderCredential } from '../../kernel/index.js';
import type { EnvProviderKeys } from '../../config.js';
import type { ResolvedCredential } from '../../providers/provider-pack.js';

/**
 * Where a model call gets its credential. `CredentialResolver` answers from
 * the tenant's vaulted credentials and the platform's; `EnvCredentialLookup`
 * answers from the environment alone and is what the offline CLI uses, since
 * it has no database to ask about tenants.
 */
export interface CredentialLookup {
  /**
   * `credential` is the name a model asks for; left out, the one named after
   * the provider. `run` is the run the call is for, told to a credential
   * lookup; left out for a call made outside one.
   */
  resolve(tenantId: string, provider: Provider, credential?: string | null, run?: CredentialRun): Promise<ResolvedCredential>;
}

export interface CredentialRun {
  runId: string;
  rootRunId: string;
}

export const CREDENTIAL_LOOKUP = Symbol('CredentialLookup');

export class EnvCredentialLookup implements CredentialLookup {
  constructor(private readonly keys: EnvProviderKeys) {}

  async resolve(_tenantId: string, provider: Provider, credential?: string | null): Promise<ResolvedCredential> {
    const found = credential ? null : envCredential(this.keys, provider);
    if (!found) {
      throw new MissingProviderCredential(provider, credential ? `No credential "${credential}" offline.` : `No ${provider} credential in the environment.`);
    }
    return found;
  }
}

/** The platform's credential for a provider, from the environment; null when it has none. */
export function envCredential(keys: EnvProviderKeys, provider: Provider): ResolvedCredential | null {
  switch (provider) {
    case 'synthetic':
      return { provider, apiKey: '', source: 'platform' };
    case 'anthropic':
      return keys.anthropic ? { provider, apiKey: keys.anthropic, source: 'platform' } : null;
    case 'openai':
      return keys.openai ? { provider, apiKey: keys.openai, source: 'platform' } : null;
    case 'google':
      return keys.google ? { provider, apiKey: keys.google, source: 'platform' } : null;
    case 'azure':
      return keys.azure
        ? { provider, apiKey: keys.azure.apiKey, azureResource: keys.azure.resource, apiVersion: keys.azure.apiVersion, source: 'platform' }
        : null;
    case 'typesafe':
      return keys.typesafe ? { provider, apiKey: keys.typesafe, source: 'platform' } : null;
    case 'bedrock':
      return keys.bedrock ? { provider, apiKey: '', aws: { region: keys.bedrock.region }, source: 'platform' } : null;
    case 'openai_compatible':
      return keys.openaiCompatible
        ? { provider, apiKey: keys.openaiCompatible.apiKey, baseUrl: keys.openaiCompatible.baseUrl, source: 'platform' }
        : null;
    default:
      return null;
  }
}

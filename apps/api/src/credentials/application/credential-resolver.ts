import { Inject, Injectable } from '@nestjs/common';
import type { Provider } from '@junction/shared/v1';
import { JUNCTION_CONFIG, type JunctionConfig } from '../../config.js';
import { DEPLOYMENT_CONFIG } from '../../deployment/application/load.js';
import { defaultKeyMode, type DeploymentConfig } from '../../deployment/domain/config.js';
import { MissingProviderCredential, SecretRef, TenantId, type SecretVaultProvider } from '../../kernel/index.js';
import { Metrics } from '../../observability/metrics.js';
import type { ResolvedCredential } from '../../providers/provider-pack.js';
import { TenantDirectory } from '../../tenancy/application/tenant-directory.js';
import type { StoredCredential } from '../domain/credential.js';
import { CALLBACK_CREDENTIALS, type CredentialCallbacks } from './credential-callbacks.js';
import { envCredential, type CredentialLookup, type CredentialRun } from './credential-lookup.js';
import { CREDENTIAL_STORE, type CredentialStore } from './credential-store.js';
import { SECRET_VAULT, type SecretVault } from './secret-vault.js';

/**
 * Which credential pays for a call.
 *
 * The credential is looked up by name: the one the model names, else the one
 * named after its provider. The tenant's own first. Then, unless the tenant
 * is `byok_only`, the platform's: a platform credential of that name from
 * the deployment config, else the one in the environment. For a `byok_only`
 * tenant a missing credential is a loud refusal rather than a quiet charge
 * to our account. A synthetic model needs none.
 *
 * Either kind's key is in the vault, or fetched from the credential lookup
 * it names (`from`) for this call. A lookup also says whose key it handed
 * out, so a platform credential `from` one can carry the tenant's own key,
 * and then a `byok_only` tenant may use it.
 */
@Injectable()
export class CredentialResolver implements CredentialLookup {
  constructor(
    @Inject(CREDENTIAL_STORE) private readonly store: CredentialStore,
    private readonly tenants: TenantDirectory,
    @Inject(SECRET_VAULT) private readonly vault: SecretVault,
    @Inject(CALLBACK_CREDENTIALS) private readonly callbacks: CredentialCallbacks,
    @Inject(JUNCTION_CONFIG) private readonly config: JunctionConfig,
    @Inject(DEPLOYMENT_CONFIG) private readonly deployment: DeploymentConfig | null,
  ) {}

  async resolve(tenantId: string, provider: Provider, credential?: string | null, run?: CredentialRun): Promise<ResolvedCredential> {
    const resolved = await this.find(tenantId, provider, credential, run);
    Metrics.CredentialResolutions.inc({ provider, source: resolved.source });
    return resolved;
  }

  private async find(tenantId: string, provider: Provider, credential?: string | null, run?: CredentialRun): Promise<ResolvedCredential> {
    if (provider === 'synthetic') return { provider, apiKey: '', source: 'platform' };
    const name = credential ?? provider;

    // The tenant's key mode is the directory's, held per pod; both candidates, its own and the
    // platform's, in one read, and the order of preference applied below.
    const [tenant, candidates] = await Promise.all([this.tenants.resolve(TenantId.from(tenantId)), this.store.candidates(tenantId, name)]);
    const keyMode = tenant.keyMode ?? defaultKeyMode(this.deployment);

    const own = candidates.find((row) => row.tenantId === tenantId);
    if (own) return this.open(checked(own, provider), 'tenant', tenantId, run);

    const platform = candidates.find((row) => row.tenantId === null);
    if (keyMode === 'byok_only') {
      // A platform credential's lookup can hand out the tenant's own key; one that says so is the tenant's.
      if (platform?.source === 'callback') {
        const opened = await this.open(checked(platform, provider), 'platform', tenantId, run);
        if (opened.source === 'tenant') return opened;
      }
      throw new MissingProviderCredential(provider, `This tenant is byok_only and has no working credential "${name}" for ${provider}.`);
    }
    if (platform) return this.open(checked(platform, provider), 'platform', tenantId, run);

    const fromEnv = credential ? null : envCredential(this.config.envProviderKeys, provider);
    if (!fromEnv) {
      throw new MissingProviderCredential(provider, `No credential "${name}" for ${provider}: the tenant has none and the platform is not configured with one.`);
    }
    return fromEnv;
  }

  /** `owner`: whose credential the row is. A vaulted key is its owner's; a looked-up one is whoever the lookup says. */
  private async open(row: StoredCredential, owner: 'tenant' | 'platform', tenantId: string, run?: CredentialRun): Promise<ResolvedCredential> {
    const provider = row.provider;
    const fields = {
      provider,
      baseUrl: row.baseUrl,
      azureResource: row.azureResource,
      apiVersion: row.apiVersion,
      aws: row.aws,
    };
    const headers = row.headers;
    const source = row.source;
    switch (source) {
      case 'vault': {
        // A Bedrock role, or the platform's own AWS identity, has no secret.
        const secret = row.secretName
          ? await this.vault.read(SecretRef.create({ vault: row.secretVault as SecretVaultProvider, name: row.secretName, vaultId: row.secretVaultId }))
          : '';
        if (secret === null) throw new MissingProviderCredential(provider, `Credential "${row.name}" has no key in the vault any more.`);
        return { ...fields, apiKey: secret, headers, source: owner };
      }
      case 'callback': {
        const lookup = row.sourceName as string;
        const key = await this.callbacks.key(lookup, { tenantId, provider, credential: row.name, ...run });
        return {
          ...fields,
          apiKey: key.apiKey,
          headers: { ...headers, ...key.headers },
          source: key.payer,
          callback: { cached: key.cached, forget: () => this.callbacks.forget(lookup, tenantId, row.name) },
        };
      }
      default:
        throw new MissingProviderCredential(provider, `Credential "${row.name}" has a key source this version does not know: "${String(source)}".`);
    }
  }
}

/** A credential found by name has to be for the provider asked about. */
function checked(row: StoredCredential, provider: Provider): StoredCredential {
  if (row.provider !== provider) throw new MissingProviderCredential(provider, `Credential "${row.name}" is for ${row.provider}, not ${provider}.`);
  return row;
}

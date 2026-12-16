import { Inject, Injectable } from '@nestjs/common';
import type { PutCredentialBody } from '@junction/shared/v1';
import { DEPLOYMENT_CONFIG } from '../../deployment/application/load.js';
import type { DeploymentConfig } from '../../deployment/domain/config.js';
import { InvariantViolation, SecretRef, SecretVaultProvider, credentialSecretKey } from '../../kernel/index.js';
import type { StoredCredential } from '../domain/credential.js';
import { credentialNameProblem, credentialProblems, providerOf } from '../domain/credential-problems.js';
import { CREDENTIAL_STORE, type CredentialStore } from './credential-store.js';
import { SECRET_VAULT, type SecretVault } from './secret-vault.js';

export type CredentialInput = PutCredentialBody;

/**
 * Credentials, by name: a tenant's own (`owner` a tenant id) or the
 * platform's (`owner` null, written only by the deployment config). Either
 * kind holds its key in the vault, the row keeping a pointer to it, or says
 * which credential lookup to ask for it (`from`) and holds none. Registering
 * a name again replaces the row and its key. The API and the deployment
 * config write through here.
 */
@Injectable()
export class CredentialService {
  private readonly lookups: ReadonlySet<string>;

  constructor(
    @Inject(CREDENTIAL_STORE) private readonly store: CredentialStore,
    @Inject(SECRET_VAULT) private readonly vault: SecretVault,
    @Inject(DEPLOYMENT_CONFIG) deployment: DeploymentConfig | null,
  ) {
    this.lookups = new Set(Object.keys(deployment?.platform.credentialLookups ?? {}));
  }

  async put(owner: string | null, name: string, input: CredentialInput): Promise<StoredCredential> {
    const nameProblem = credentialNameProblem(name);
    if (nameProblem) throw new InvariantViolation(nameProblem);
    const named = providerOf(name, input);
    if (named.kind === 'problem') throw new InvariantViolation(named.problem);
    const provider = named.provider;
    const problems = credentialProblems(owner, provider, input, this.lookups);
    if (problems.length > 0) throw new InvariantViolation(`The credential is invalid: ${problems.join('; ')}.`);

    const secret = input.from === undefined ? input.apiKey?.trim() : undefined;
    const key = credentialSecretKey(owner, name);
    const ref = secret ? await this.vault.put(key, secret) : null;
    // A credential that no longer has a secret (a key replaced by a role, or by a lookup) leaves none behind.
    if (!ref) await this.vault.forget(SecretRef.create({ vault: SecretVaultProvider.Postgres, name: key }));
    return this.store.upsert(owner, name, {
      provider,
      source: input.from === undefined ? 'vault' : 'callback',
      sourceName: input.from ?? null,
      secretVault: ref?.vault ?? null,
      secretName: ref?.name ?? null,
      secretVaultId: ref?.vaultId ?? null,
      baseUrl: input.baseUrl ?? null,
      azureResource: input.azureResource ?? null,
      apiVersion: input.apiVersion ?? null,
      headers: input.headers ?? {},
      aws: provider === 'bedrock' ? (input.aws ?? null) : null,
    });
  }

  list(owner: string | null): Promise<StoredCredential[]> {
    return this.store.list(owner);
  }

  async remove(owner: string | null, name: string): Promise<boolean> {
    const removed = await this.store.remove(owner, name);
    if (!removed) return false;
    if (removed.secretName) {
      await this.vault.forget(SecretRef.create({ vault: removed.secretVault as SecretVaultProvider, name: removed.secretName, vaultId: removed.secretVaultId }));
    }
    return true;
  }
}

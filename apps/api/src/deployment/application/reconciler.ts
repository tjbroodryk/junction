import { Inject, Injectable, Logger } from '@nestjs/common';
import type { PutDeploymentBody, PutCredentialBody } from '@junction/shared/v1';
import { CredentialService } from '../../credentials/application/credential.service.js';
import { UNIT_OF_WORK, type UnitOfWork } from '../../database/unit-of-work.js';
import { CompactionService } from '../../harness/application/compaction.js';
import { canonicalHash } from '../../kernel/index.js';
import { BUILT_IN_DEFAULT_POLICIES } from '../../limits/application/default-policies.js';
import { Policies } from '../../limits/application/policies.js';
import type { PolicySpec } from '../../limits/domain/policy.js';
import { DEFAULTS_OWNER, DERIVED_SEPARATOR, PLATFORM_OWNER } from '../../limits/domain/resource-key.js';
import { ModelDeployments } from '../../models/application/model-deployments.js';
import { TenantDirectory } from '../../tenancy/application/tenant-directory.js';
import { TENANT_STORE, type TenantStore } from '../../tenancy/application/tenant-store.js';
import { queuePolicies, type DeploymentConfig, type QueueEntry, type TenantEntry } from '../domain/config.js';
import { DEPLOYMENT_STORE, type DeploymentStore } from './deployment-store.js';

export interface ApplyResult {
  changed: boolean;
  hash: string;
  tenants: number;
  /** Listed before and not now: their settings are the API's again. */
  releasedTenants: number;
}

/**
 * Makes the database say what the deployment config says, and nothing else.
 *
 * The platform's side (its policies, credentials and model deployments)
 * always, and the settings of each tenant the file lists, which become
 * managed: everything such a tenant has that the file does not list goes
 * (policies, credentials, model deployments, compaction policies). A tenant
 * listed before and left out now is released rather than disabled: what the
 * file gave it goes, and its settings are the API's again. Tenants the file
 * never listed are not touched.
 *
 * One transaction under an advisory lock, so pods booting together apply
 * it once and nothing sees half of it. Skipped entirely when the hash is
 * the one already applied. The hash covers resolved secrets, so a rotated
 * key counts as a change; only the sha256 is stored.
 */
@Injectable()
export class DeploymentReconciler {
  private readonly logger = new Logger(DeploymentReconciler.name);

  constructor(
    @Inject(UNIT_OF_WORK) private readonly uow: UnitOfWork,
    @Inject(DEPLOYMENT_STORE) private readonly store: DeploymentStore,
    @Inject(TENANT_STORE) private readonly tenants: TenantStore,
    private readonly policies: Policies,
    private readonly credentials: CredentialService,
    private readonly compaction: CompactionService,
    private readonly models: ModelDeployments,
    private readonly directory: TenantDirectory,
  ) {}

  async apply(config: DeploymentConfig): Promise<ApplyResult> {
    const hash = hashOf(config);
    return this.uow.run(async () => {
      await this.store.lock();
      if ((await this.store.appliedHash()) === hash) return { changed: false, hash, tenants: config.tenants.length, releasedTenants: 0 };

      await this.platformPolicies(config.platform);
      await this.replaceCredentials(null, config.platform.credentials);
      await this.replaceDeployments(null, config.platform.deployments);

      for (const entry of config.tenants) await this.tenant(entry);
      const ids = config.tenants.map((entry) => entry.id);
      const released = await this.tenants.manage(ids);
      for (const id of released) await this.tenant(unlisted(id));
      await this.directory.changed([...ids, ...released]);

      await this.store.recordApplied(hash);
      this.logger.log(`Applied deployment config ${hash.slice(0, 12)}: ${ids.length} tenant(s), ${released.length} released.`);
      return { changed: true, hash, tenants: ids.length, releasedTenants: released.length };
    });
  }

  /**
   * No deployment config: the tenants still get the built-in defaults.
   * Logged rather than thrown, unlike a config that fails to apply: with no
   * database there is nothing to serve anyway, and the defaults written by
   * the last boot are still there.
   */
  async withoutConfig(): Promise<void> {
    try {
      await this.uow.run(async () => {
        await this.store.lock();
        await this.defaultPolicies(null);
      });
    } catch (error) {
      this.logger.error(`Could not write the built-in default policies: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** A tenant's settings, made what the entry says. */
  private async tenant(entry: TenantEntry): Promise<void> {
    await this.tenants.ensure(entry.id);
    await this.tenants.update(entry.id, { keyMode: entry.keyMode, disabled: entry.disabled });
    await this.tenantPolicies(entry.id, entry);
    await this.replaceCredentials(entry.id, entry.credentials);
    await this.replaceDeployments(entry.id, entry.deployments);
    await this.compactionPolicies(entry.id, entry);
  }

  private async tenantPolicies(tenantId: string, entry: TenantEntry): Promise<void> {
    await this.replacePolicies(tenantId, [...entry.policies, ...queuePolicies(entry.queues)]);
  }

  private async platformPolicies(platform: DeploymentConfig['platform']): Promise<void> {
    await this.replacePolicies(PLATFORM_OWNER, platform.policies);
    await this.defaultPolicies(platform.defaultPolicies, platform.queues);
  }

  /**
   * The defaults every tenant has under its own policies: the config's, or
   * the built-in ones. Also run with no config at all, so an install
   * without one still bounds its tenants.
   */
  private async defaultPolicies(policies: readonly PolicySpec[] | null, queues: readonly QueueEntry[] = []): Promise<void> {
    await this.replacePolicies(DEFAULTS_OWNER, [...(policies ?? BUILT_IN_DEFAULT_POLICIES), ...queuePolicies(queues)]);
  }

  /** An owner's policies, written without it, replaced by these; pods hear once it commits. */
  private async replacePolicies(owner: string, specs: readonly PolicySpec[]): Promise<void> {
    await this.policies.replace(owner, specs.map((spec) => ({ ...spec, pattern: `${owner}${DERIVED_SEPARATOR}${spec.pattern}` })));
  }

  /** A tenant's credentials, or with no owner the platform's, replaced by the listed ones. */
  private async replaceCredentials(owner: string | null, wanted: Record<string, PutCredentialBody>): Promise<void> {
    for (const [name, credential] of Object.entries(wanted)) await this.credentials.put(owner, name, credential);
    for (const existing of await this.credentials.list(owner)) {
      if (!(existing.name in wanted)) await this.credentials.remove(owner, existing.name);
    }
  }

  /** A tenant's model deployments, or with no owner the platform's, replaced by the listed ones. */
  private async replaceDeployments(owner: string | null, wanted: Record<string, PutDeploymentBody>): Promise<void> {
    for (const [id, body] of Object.entries(wanted)) await this.models.put(owner, id, body);
    for (const existing of await this.models.owned(owner)) {
      if (!(existing.id in wanted)) await this.models.remove(owner, existing.id);
    }
  }

  private async compactionPolicies(tenantId: string, entry: TenantEntry): Promise<void> {
    for (const [name, policy] of Object.entries(entry.compactionPolicies)) await this.compaction.put(tenantId, name, policy);
    for (const stored of await this.compaction.list(tenantId)) {
      if (!(stored.name in entry.compactionPolicies)) await this.compaction.remove(tenantId, stored.name);
    }
  }
}

/** A released tenant's settings: nothing the file gave it, back to the install's defaults and enabled. */
function unlisted(id: string): TenantEntry {
  return { id, keyMode: null, disabled: false, policies: [], queues: [], credentials: {}, deployments: {}, compactionPolicies: {} };
}

/** sha256 of the config as canonical JSON: keys sorted, so formatting and order in the file do not matter. */
export function hashOf(config: DeploymentConfig): string {
  return canonicalHash(config);
}

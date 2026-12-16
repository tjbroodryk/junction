import { Inject, Injectable } from '@nestjs/common';
import type { KeyMode } from '@junction/shared/v1';
import { UNIT_OF_WORK, type UnitOfWork } from '../../database/unit-of-work.js';
import { DEPLOYMENT_CONFIG } from '../../deployment/application/load.js';
import { defaultKeyMode, refuseWhenManaged, type DeploymentConfig } from '../../deployment/domain/config.js';
import { InvariantViolation, NotFound, TenantId } from '../../kernel/index.js';
import { tenantChangesProblems, type TenantChanges, type TenantRecord } from '../domain/tenant.js';
import { TenantDirectory } from './tenant-directory.js';
import { TENANT_STORE, type TenantStore } from './tenant-store.js';

/**
 * The install's view of its tenants, and their settings: key mode and
 * whether they are let in. A write is refused for a tenant the deployment
 * config owns, and every pod forgets the tenant once it commits.
 */
@Injectable()
export class TenantSettings {
  readonly defaultKeyMode: KeyMode;

  constructor(
    @Inject(TENANT_STORE) private readonly tenants: TenantStore,
    private readonly directory: TenantDirectory,
    @Inject(UNIT_OF_WORK) private readonly uow: UnitOfWork,
    @Inject(DEPLOYMENT_CONFIG) deployment: DeploymentConfig | null,
  ) {
    this.defaultKeyMode = defaultKeyMode(deployment);
  }

  list(): Promise<TenantRecord[]> {
    return this.tenants.list();
  }

  async get(id: string): Promise<TenantRecord> {
    const found = await this.tenants.byId(TenantId.from(id).value);
    if (!found) throw new NotFound('tenant', id);
    return found;
  }

  /** Written if no request has named it yet, so a tenant can be set up, or paused, before its first run. */
  async ensure(id: string): Promise<TenantRecord> {
    return this.tenants.ensure(TenantId.from(id).value);
  }

  async update(id: string, changes: TenantChanges): Promise<TenantRecord> {
    const problems = tenantChangesProblems(changes);
    if (problems.length > 0) throw new InvariantViolation(`The tenant's settings are invalid: ${problems.join('; ')}.`);
    const tenantId = TenantId.from(id).value;
    const updated = await this.uow.run(async () => {
      refuseWhenManaged(await this.tenants.ensure(tenantId), 'settings');
      return (await this.tenants.update(tenantId, changes)) as TenantRecord;
    });
    await this.directory.changed([tenantId]);
    return updated;
  }
}

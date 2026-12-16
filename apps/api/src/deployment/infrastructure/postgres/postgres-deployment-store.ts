import { Inject, Injectable } from '@nestjs/common';
import { eq, sql } from 'drizzle-orm';
import { UNIT_OF_WORK, type UnitOfWork } from '../../../database/unit-of-work.js';
import type { DeploymentStore } from '../../application/deployment-store.js';
import { deploymentConfig } from './schema.js';

@Injectable()
export class PostgresDeploymentStore implements DeploymentStore {
  constructor(@Inject(UNIT_OF_WORK) private readonly uow: UnitOfWork) {}

  async lock(): Promise<void> {
    await this.uow.queryable.execute(sql`SELECT pg_advisory_xact_lock(hashtext('junction.deployment_config'))`);
  }

  async appliedHash(): Promise<string | null> {
    const [applied] = await this.uow.queryable.select().from(deploymentConfig).where(eq(deploymentConfig.id, 'current')).limit(1);
    return applied?.hash ?? null;
  }

  async recordApplied(hash: string): Promise<void> {
    await this.uow.queryable
      .insert(deploymentConfig)
      .values({ id: 'current', hash })
      .onConflictDoUpdate({ target: deploymentConfig.id, set: { hash, appliedAt: sql`now()` } });
  }
}

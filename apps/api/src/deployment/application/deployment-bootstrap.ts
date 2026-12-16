import { Inject, Injectable, type OnApplicationBootstrap } from '@nestjs/common';
import type { DeploymentConfig } from '../domain/config.js';
import { DEPLOYMENT_CONFIG } from './load.js';
import { DeploymentReconciler } from './reconciler.js';

/**
 * Applies the deployment config while the app starts, before it listens: a
 * config that does not load or validate stops the boot (it is loaded as the
 * container is built), rather than serving with tenants half set up.
 */
@Injectable()
export class DeploymentBootstrap implements OnApplicationBootstrap {
  constructor(
    @Inject(DEPLOYMENT_CONFIG) private readonly config: DeploymentConfig | null,
    private readonly reconciler: DeploymentReconciler,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (this.config) await this.reconciler.apply(this.config);
    else await this.reconciler.withoutConfig();
  }
}

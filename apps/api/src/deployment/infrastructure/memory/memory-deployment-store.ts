import type { DeploymentStore } from '../../application/deployment-store.js';

/** One process, so there is nothing to lock against. */
export class MemoryDeploymentStore implements DeploymentStore {
  private hash: string | null = null;

  async lock(): Promise<void> {}

  async appliedHash(): Promise<string | null> {
    return this.hash;
  }

  async recordApplied(hash: string): Promise<void> {
    this.hash = hash;
  }
}

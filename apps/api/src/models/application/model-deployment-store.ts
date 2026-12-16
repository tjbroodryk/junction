import type { ModelDeploymentRecord } from '../domain/deployments.js';

/** Model deployments as stored. Which one a name means is `ModelDeployments`' business. */
export interface ModelDeploymentStore {
  byKeys(keys: readonly string[]): Promise<ModelDeploymentRecord[]>;
  /** The platform's and, with an owner, its own: by owner (the platform's last), then id. */
  visibleTo(owner: string | null): Promise<ModelDeploymentRecord[]>;
  /** One owner's alone, by id; null for the platform's. */
  ownedBy(owner: string | null): Promise<ModelDeploymentRecord[]>;
  /** Writes it under its key, replacing one there. */
  upsert(record: ModelDeploymentRecord): Promise<ModelDeploymentRecord>;
  /** False when the owner had none under that key. */
  remove(owner: string | null, key: string): Promise<boolean>;
}

export const MODEL_DEPLOYMENT_STORE = Symbol('ModelDeploymentStore');

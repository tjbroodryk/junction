/**
 * What the reconciler keeps of its own: which config it last applied, and
 * a lock so pods booting together apply it once. Both inside the unit of
 * work the reconciler opens.
 */
export interface DeploymentStore {
  /** Held until the transaction ends. */
  lock(): Promise<void>;
  /** The hash of the config last applied; null before the first. */
  appliedHash(): Promise<string | null>;
  recordApplied(hash: string): Promise<void>;
}

export const DEPLOYMENT_STORE = Symbol('DeploymentStore');

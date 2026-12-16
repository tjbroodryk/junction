/** `dedupe` node keys, each held by the first run to take it. */
export interface DedupeStore {
  /**
   * Takes (workflow, node, key, window) for `runId`. True when this run
   * holds it, whether it just won it or won it on an earlier attempt.
   */
  take(input: { tenantId: string; workflowName: string; nodeId: string; key: string; window: string; runId: string }): Promise<boolean>;
}

export const DEDUPE_STORE = Symbol('DedupeStore');

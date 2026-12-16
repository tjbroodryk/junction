import type { DedupeStore } from '../../application/dedupe.js';

export class MemoryDedupeStore implements DedupeStore {
  private readonly holders = new Map<string, string>();

  async take(input: { tenantId: string; workflowName: string; nodeId: string; key: string; window: string; runId: string }): Promise<boolean> {
    const id = JSON.stringify([input.tenantId, input.workflowName, input.nodeId, input.key, input.window]);
    if (!this.holders.has(id)) this.holders.set(id, input.runId);
    return this.holders.get(id) === input.runId;
  }
}

import { describe, expect, test } from 'bun:test';
import type { WorkflowDefinition, WorkflowNode } from '@junction/shared/v1';
import { TENANT, settled, world } from './support.js';

const OTHER = 'ten_other000000000000000';

function workflow(nodes: WorkflowNode[], output: WorkflowDefinition['output']): WorkflowDefinition {
  return { kind: 'workflow', schemaVersion: 1, name: 'test-flow', inputSchema: { type: 'object' }, nodes, output };
}

const ask = () => workflow([{ id: 'ask', type: 'human_input', prompt: 'ok?' } as WorkflowNode], { said: { $expr: 'nodes.ask.output' } });

// Pausing needs pauses in Postgres or Redis: `test/app/pause.test.ts`.
describe('cancelling a run group or a tenant', () => {
  test('a group cancels every unfinished run in it and counts them', async () => {
    const w = world();
    const one = await w.runs.start({ tenantId: TENANT, definition: ask(), input: {}, groupKey: 'batch' });
    const two = await w.runs.start({ tenantId: TENANT, definition: ask(), input: {}, groupKey: 'batch' });
    const done = await w.runs.start({ tenantId: TENANT, definition: workflow([{ id: 'v', type: 'value', value: 1 } as WorkflowNode], 'done'), input: {}, groupKey: 'batch' });
    const outside = await w.runs.start({ tenantId: TENANT, definition: ask(), input: {}, groupKey: 'other' });
    for (const id of [one.run.id, two.run.id, done.run.id, outside.run.id]) await settled(w, id);

    expect(await w.controls.cancel(TENANT, 'batch', 'stop')).toBe(2);
    expect((await settled(w, one.run.id)).status).toBe('cancelled');
    expect((await settled(w, two.run.id)).cancelReason).toBe('stop');
    expect((await settled(w, done.run.id)).status).toBe('completed');
    expect((await settled(w, outside.run.id)).status).toBe('waiting');
  });

  test("a tenant's cancel reaches every group and the runs in none, and no other tenant's", async () => {
    const w = world();
    const grouped = await w.runs.start({ tenantId: TENANT, definition: ask(), input: {}, groupKey: 'a' });
    const loose = await w.runs.start({ tenantId: TENANT, definition: ask(), input: {} });
    const other = await w.runs.start({ tenantId: OTHER, definition: ask(), input: {} });
    for (const id of [grouped.run.id, loose.run.id, other.run.id]) await settled(w, id);

    expect(await w.controls.cancel(TENANT, null, 'operator')).toBe(2);
    expect((await settled(w, grouped.run.id)).status).toBe('cancelled');
    expect((await settled(w, loose.run.id)).status).toBe('cancelled');
    expect((await settled(w, other.run.id)).status).toBe('waiting');
  });
});

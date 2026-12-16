import { describe, expect, test } from 'bun:test';
import type { WorkflowDefinition, WorkflowNode } from '@junction/shared/v1';
import { ConflictingState } from '../../src/kernel/index.js';
import { TENANT, world } from './support.js';

const once: WorkflowDefinition = {
  kind: 'workflow',
  schemaVersion: 1,
  name: 'once',
  inputSchema: { type: 'object' },
  nodes: [{ id: 'v', type: 'value', value: 1 } as WorkflowNode],
  output: 'done',
};

describe('starting a run with an idempotency key', () => {
  test('the same request again is the first run, defaults sent or left out alike', async () => {
    const w = world();
    const first = await w.runs.start({ tenantId: TENANT, definition: once, input: { a: 1 }, idempotencyKey: 'k' });
    expect(first.created).toBe(true);
    const again = await w.runs.start({ tenantId: TENANT, definition: once, input: { a: 1 }, idempotencyKey: 'k', trigger: 'api', priority: 0, metadata: {} });
    expect(again).toMatchObject({ created: false, run: { id: first.run.id } });
  });

  test('the key on a different request is a conflict naming the run that has it, and starts nothing', async () => {
    const w = world();
    const first = await w.runs.start({ tenantId: TENANT, definition: once, input: { a: 1 }, idempotencyKey: 'k' });
    for (const changed of [{ input: { a: 2 } }, { priority: 3 }, { groupKey: 'batch' }, { definition: { ...once, name: 'twice' } }]) {
      const attempt = w.runs.start({ tenantId: TENANT, definition: once, input: { a: 1 }, idempotencyKey: 'k', ...changed });
      await expect(attempt).rejects.toBeInstanceOf(ConflictingState);
      await expect(attempt).rejects.toThrow(first.run.id);
    }
    expect(await w.store.listRuns(TENANT, { limit: 10 })).toHaveLength(1);
  });

  test('a run from before hashes were kept is taken as it is', async () => {
    const w = world();
    const { run } = await w.store.createRun({ id: 'run_legacy', tenantId: TENANT, processKind: 'workflow', processName: once.name, definition: once, input: null, idempotencyKey: 'old' });
    const again = await w.runs.start({ tenantId: TENANT, definition: once, input: { anything: true }, idempotencyKey: 'old' });
    expect(again).toMatchObject({ created: false, run: { id: run.id } });
  });

  test("another tenant's key of the same name is its own", async () => {
    const w = world();
    const mine = await w.runs.start({ tenantId: TENANT, definition: once, input: { a: 1 }, idempotencyKey: 'k' });
    const theirs = await w.runs.start({ tenantId: 'ten_other000000000000000', definition: once, input: { a: 2 }, idempotencyKey: 'k' });
    expect(theirs.created).toBe(true);
    expect(theirs.run.id).not.toBe(mine.run.id);
  });
});

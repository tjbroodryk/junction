import { describe, expect, test } from 'bun:test';
import type { CollectionFlush, WorkflowDefinition } from '@junction/shared/v1';
import { TENANT, settled, world, type World } from './support.js';

const summarise: WorkflowDefinition = {
  kind: 'workflow',
  schemaVersion: 1,
  name: 'summarise',
  inputSchema: { type: 'object', properties: { collection: { type: 'string' }, items: { type: 'array' } }, required: ['items'] },
  nodes: [{ id: 'count', type: 'value', value: { $expr: 'size(input.items)' } }],
  output: { count: { $expr: 'nodes.count.output' }, items: { $expr: 'input.items' } },
};

/** Returns its whole input, so a test sees exactly what the flush started it with. */
const echo: WorkflowDefinition = {
  kind: 'workflow',
  schemaVersion: 1,
  name: 'echo',
  inputSchema: { type: 'object' },
  nodes: [],
  output: { $expr: 'input' },
};

const signup: WorkflowDefinition = {
  kind: 'workflow',
  schemaVersion: 1,
  name: 'signup',
  inputSchema: { type: 'object', properties: { email: { type: 'string' } }, required: ['email'] },
  nodes: [{ id: 'add', type: 'collect', collection: 'new-users', item: { email: { $expr: 'input.email' } } }],
  output: 'queued',
};

async function flushRuns(w: World) {
  const runs = await w.runs.list(TENANT, {});
  return runs.filter((run) => (run.metadata as { collection?: unknown }).collection);
}

describe('collections', () => {
  test('collect appends, and reaching maxItems flushes into a run of the workflow with the items in order', async () => {
    const w = world();
    await w.collections.put(TENANT, 'new-users', { maxItems: 3, workflow: summarise });

    for (const email of ['a@x', 'b@x']) {
      const { run } = await w.runs.start({ tenantId: TENANT, definition: signup, input: { email } });
      expect((await settled(w, run.id)).output).toBe('queued');
    }
    expect((await w.collections.get(TENANT, 'new-users')).pending).toBe(2);
    expect(await flushRuns(w)).toHaveLength(0);

    const third = await w.runs.start({ tenantId: TENANT, definition: signup, input: { email: 'c@x' } });
    await settled(w, third.run.id);
    const [flush] = await flushRuns(w);
    expect(flush).toBeDefined();
    const done = await settled(w, flush!.id);
    expect(done.output).toEqual({ count: 3, items: [{ email: 'a@x' }, { email: 'b@x' }, { email: 'c@x' }] });
    expect(done.trigger).toBe('system');
    expect((await w.collections.get(TENANT, 'new-users')).pending).toBe(0);
  });

  test('a cron flushes through the sweeper, and books the next', async () => {
    const w = world();
    const { nextFlushAt } = await w.collections.put(TENANT, 'new-users', { cron: '0 * * * *', workflow: summarise });
    expect(nextFlushAt).not.toBeNull();

    const { run } = await w.runs.start({ tenantId: TENANT, definition: signup, input: { email: 'a@x' } });
    await settled(w, run.id);
    expect((await w.sweeper.sweep()).flushedCollections).toBe(0);

    w.clock.set(new Date(nextFlushAt!));
    expect((await w.sweeper.sweep()).flushedCollections).toBe(1);
    const [flush] = await flushRuns(w);
    expect((await settled(w, flush!.id)).output).toMatchObject({ count: 1 });
    expect(new Date((await w.collections.get(TENANT, 'new-users')).nextFlushAt!).getTime()).toBe(new Date(nextFlushAt!).getTime() + 3_600_000);
  });

  test('a burst flushes one batch of maxItems for each full one, and leaves the rest waiting', async () => {
    const w = world();
    await w.collections.put(TENANT, 'new-users', { maxItems: 2, workflow: echo });
    const append = (n: number) => w.collections.append({ tenantId: TENANT, collection: 'new-users', item: { n }, runId: `run_${n}`, nodePath: 'add' });
    for (let n = 0; n < 5; n += 1) await append(n);

    const flushes = await Promise.all((await flushRuns(w)).map(async (run) => (await settled(w, run.id)).output as CollectionFlush));
    expect(flushes.map((flush) => flush.items).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))).toEqual([
      [{ n: 0 }, { n: 1 }],
      [{ n: 2 }, { n: 3 }],
    ]);
    expect(flushes.every((flush) => flush.count === 2 && flush.window.reason === 'count')).toBe(true);
    expect((await w.collections.get(TENANT, 'new-users')).pending).toBe(1);
  });

  test('the flush says when its items came and why it went, and reduces them', async () => {
    const w = world();
    await w.collections.put(TENANT, 'orders', {
      cron: '0 * * * *',
      reduce: {
        total: 'sum(items.map(i, i.total))',
        biggest: 'max(items.map(i, i.total))',
        people: 'size(distinct(items.map(i, i.user)))',
        broken: 'sum(items.map(i, i.user))',
      },
      workflow: echo,
    });
    const first = new Date('2026-10-14T10:05:00Z');
    w.clock.set(first);
    await w.collections.append({ tenantId: TENANT, collection: 'orders', item: { total: 5, user: 'a' }, runId: 'run_1', nodePath: 'add' });
    w.clock.set(new Date('2026-10-14T10:20:00Z'));
    await w.collections.append({ tenantId: TENANT, collection: 'orders', item: { total: 7.5, user: 'b' }, runId: 'run_2', nodePath: 'add' });
    await w.collections.append({ tenantId: TENANT, collection: 'orders', item: { total: 1, user: 'a' }, runId: 'run_3', nodePath: 'add' });

    const flushedAt = new Date('2026-10-14T11:00:00Z');
    w.clock.set(flushedAt);
    expect((await w.sweeper.sweep()).flushedCollections).toBe(1);
    const [flush] = await flushRuns(w);
    expect((await settled(w, flush!.id)).output).toEqual({
      collection: 'orders',
      items: [{ total: 5, user: 'a' }, { total: 7.5, user: 'b' }, { total: 1, user: 'a' }],
      count: 3,
      reduced: { total: 13.5, biggest: 7.5, people: 2, broken: null },
      window: { from: first.toISOString(), to: flushedAt.toISOString(), flushedAt: flushedAt.toISOString(), reason: 'time' },
    });
  });

  test('a manual flush goes even when empty; a cron with nothing waiting starts nothing', async () => {
    const w = world();
    const { nextFlushAt } = await w.collections.put(TENANT, 'new-users', { cron: '0 * * * *', workflow: echo });
    w.clock.set(new Date(nextFlushAt!));
    await w.sweeper.sweep();
    expect(await flushRuns(w)).toHaveLength(0);

    const flushed = await w.collections.flush(TENANT, 'new-users');
    expect(flushed).toMatchObject({ items: 0 });
    expect((await settled(w, flushed!.runId)).output).toMatchObject({ items: [], count: 0, window: { from: null, reason: 'manual' } });
  });

  test('an append is once per run and node, so a retried collect adds nothing', async () => {
    const w = world();
    await w.collections.put(TENANT, 'new-users', { maxItems: 10, workflow: summarise });
    const append = () => w.collections.append({ tenantId: TENANT, collection: 'new-users', item: { email: 'a@x' }, runId: 'run_1', nodePath: 'add' });
    await append();
    await append();
    expect((await w.collections.get(TENANT, 'new-users')).pending).toBe(1);
  });

  test('a collection is refused without a policy, with a bad cron, or with a workflow that would not run', async () => {
    const w = world();
    await expect(w.collections.put(TENANT, 'c', { workflow: summarise })).rejects.toMatchObject({
      problems: [{ path: '/', message: 'a collection flushes on maxItems, a cron, or both' }],
    });
    await expect(w.collections.put(TENANT, 'c', { maxItems: 2, workflow: { ...summarise, output: { $expr: 'nodes.missing.output' } } })).rejects.toMatchObject({
      problems: [{ path: '/workflow/output' }],
    });
    await expect(w.collections.put(TENANT, 'c', { cron: 'every tuesday', workflow: summarise })).rejects.toMatchObject({ problems: [{ path: '/cron' }] });
    await expect(w.collections.put(TENANT, 'c', { maxItems: 2, reduce: { total: 'sum(items.map(i, ' }, workflow: summarise })).rejects.toMatchObject({
      problems: [{ path: '/reduce/total' }],
    });
  });

  test('collecting into a collection that does not exist fails the node', async () => {
    const w = world();
    const { run } = await w.runs.start({ tenantId: TENANT, definition: signup, input: { email: 'a@x' } });
    const done = await settled(w, run.id);
    expect(done.status).toBe('failed');
    expect(done.error?.message).toContain('there is no collection "new-users"');
  });
});

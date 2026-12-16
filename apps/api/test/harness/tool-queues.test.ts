import { describe, expect, test } from 'bun:test';
import type { DirectToolDefinition, WorkflowDefinition, WorkflowNode } from '@junction/shared/v1';
import type { HandedOut, ToolSender } from '../../src/harness/application/tool-hand-outs.js';
import { MemoryResourceGate } from '../../src/harness/infrastructure/memory/memory-resource-gate.js';
import { queueKey, toolKey } from '../../src/limits/domain/resource-key.js';
import { TENANT, readFileTool, settled, tickTo, world, type World } from './support.js';

function workflow(nodes: WorkflowNode[], output: WorkflowDefinition['output']): WorkflowDefinition {
  return {
    kind: 'workflow',
    schemaVersion: 1,
    name: 'test-flow',
    inputSchema: { type: 'object' },
    nodes,
    output,
  };
}

const readOne = (tool: DirectToolDefinition = readFileTool(), policy?: WorkflowNode['policy']) =>
  workflow(
    [
      {
        id: 'read',
        type: 'tool',
        tool,
        args: { path: 'a.ts' },
        ...(policy ? { policy } : {}),
      } as WorkflowNode,
    ],
    { got: { $expr: 'nodes.read.output.content' } },
  );

const lease = (
  w: World,
  queue: string | string[],
  options: { leaseMs?: number; tools?: string[] } = {},
) =>
  w.toolHandOuts.lease({
    tenantId: TENANT,
    queues: [queue].flat(),
    tools: options.tools ?? null,
    max: 10,
    leaseMs: options.leaseMs ?? 60_000,
  });

describe('tool calls on a queue', () => {
  test("a run's tool calls go to its queue, a worker leases and answers one, and the run goes on", async () => {
    const w = world();
    const { run } = await w.runs.start({
      tenantId: TENANT,
      definition: readOne(),
      input: {},
      toolQueue: 'files',
    });
    await settled(w, run.id);

    const [work, ...more] = await lease(w, 'files');
    expect(more).toHaveLength(0);
    expect(work?.interrupt.payload).toMatchObject({
      toolName: 'read_file',
      input: { path: 'a.ts' },
      queue: 'files',
    });
    expect(work?.handout).toBe(1);
    // Out with this worker: nobody else gets it.
    expect(await lease(w, 'files')).toHaveLength(0);

    await w.interrupts.resolve(
      TENANT,
      work!.interrupt.id,
      { outcome: 'success', output: { content: 'hi' } },
      'worker',
    );
    expect((await settled(w, run.id)).output).toEqual({ got: 'hi' });
    // Answered: nobody can hold it or take it again.
    expect(await w.toolHandOuts.renew(TENANT, work!.interrupt.id, 10_000)).toBeNull();
    expect(await lease(w, 'files')).toHaveLength(0);
  });

  test('calls woken late together are handed out at the rate, not at once: a worker gets only what may start now', async () => {
    // One call a second, no burst past one.
    const policies = {
      [toolKey(TENANT, 'read_file')]: { capacity: 1, refillAmount: 1, refillPeriodMs: 1_000 },
    };
    const w = world([], { gate: (clock) => new MemoryResourceGate(clock, policies) });
    const t0 = w.clock.now().getTime();
    const runs = [];
    for (let i = 0; i < 3; i += 1)
      runs.push(
        (
          await w.runs.start({
            tenantId: TENANT,
            definition: readOne(),
            input: {},
            toolQueue: 'files',
          })
        ).run,
      );
    for (const run of runs) await settled(w, run.id);
    // Booked at t0, t0+1s and t0+2s. The first goes now; the others are woken late, together, at t0+5s.
    expect(await lease(w, 'files')).toHaveLength(1);
    w.clock.set(new Date(t0 + 5_000));
    for (const run of runs) await settled(w, run.id);

    const first = await w.toolHandOuts.leaseDue({
      tenantId: TENANT,
      queues: ['files'],
      tools: null,
      max: 10,
      leaseMs: 60_000,
    });
    expect(first.calls).toHaveLength(1);
    // The other one may go a second after the one just handed out, and is held until then.
    expect(first.nextAt?.getTime()).toBe(t0 + 6_000);
    expect(await lease(w, 'files')).toHaveLength(0);
    w.clock.set(new Date(t0 + 6_000));
    expect(await lease(w, 'files')).toHaveLength(1);
  });

  test('calls whose time passed while no worker took them go out at the rate when one does, not as a backlog', async () => {
    const policies = {
      [toolKey(TENANT, 'read_file')]: { capacity: 1, refillAmount: 1, refillPeriodMs: 1_000 },
    };
    const w = world([], { gate: (clock) => new MemoryResourceGate(clock, policies) });
    const t0 = w.clock.now().getTime();
    const runs = [];
    for (let i = 0; i < 4; i += 1)
      runs.push(
        (
          await w.runs.start({
            tenantId: TENANT,
            definition: readOne(),
            input: {},
            toolQueue: 'files',
          })
        ).run,
      );
    // Booked a second apart; every call opened by t0+4s, and no worker leases until t0+60s.
    for (const run of runs) await settled(w, run.id);
    w.clock.set(new Date(t0 + 4_000));
    for (const run of runs) await settled(w, run.id);
    w.clock.set(new Date(t0 + 60_000));

    const now = await w.toolHandOuts.leaseDue({
      tenantId: TENANT,
      queues: ['files'],
      tools: null,
      max: 10,
      leaseMs: 60_000,
    });
    expect(now.calls).toHaveLength(1);
    expect(now.nextAt?.getTime()).toBe(t0 + 61_000);
    w.clock.set(new Date(t0 + 61_000));
    expect(await lease(w, 'files')).toHaveLength(1);
  });

  test("a queue's maxConcurrency bounds its calls in flight; the next is offered as one is answered", async () => {
    // As `queues: { files: { maxConcurrency: 1 } }` writes it.
    const policies = {
      [queueKey(TENANT, 'files')]: {
        capacity: 1,
        refillAmount: 0,
        refillPeriodMs: 1_000,
        returnsOnRelease: true,
      },
    };
    const w = world([], { gate: (clock) => new MemoryResourceGate(clock, policies) });
    const first = await w.runs.start({
      tenantId: TENANT,
      definition: readOne(),
      input: {},
      toolQueue: 'files',
    });
    const second = await w.runs.start({
      tenantId: TENANT,
      definition: readOne(),
      input: {},
      toolQueue: 'files',
    });
    await settled(w, first.run.id);
    await settled(w, second.run.id);

    const [work, ...more] = await lease(w, 'files');
    expect(more).toHaveLength(0);
    expect(await lease(w, 'files')).toHaveLength(0);

    await w.interrupts.resolve(
      TENANT,
      work!.interrupt.id,
      { outcome: 'success', output: { content: 'hi' } },
      'worker',
    );
    const done = work!.interrupt.runId;
    const waiting = done === first.run.id ? second.run.id : first.run.id;
    await settled(w, done);
    await settled(w, waiting);
    const [next] = await lease(w, 'files');
    expect(next?.interrupt.runId).toBe(waiting);
  });

  test("a tool's own queue wins over the run's, and a call with neither is the caller's", async () => {
    const w = world();
    const { run } = await w.runs.start({
      tenantId: TENANT,
      definition: readOne({ ...readFileTool(), queue: 'disk' }),
      input: {},
      toolQueue: 'files',
    });
    await settled(w, run.id);
    expect(await lease(w, 'files')).toHaveLength(0);
    expect(await lease(w, 'disk')).toHaveLength(1);

    const plain = await w.runs.start({ tenantId: TENANT, definition: readOne(), input: {} });
    await settled(w, plain.run.id);
    const [open] = await w.interrupts.openUnderRoot(TENANT, plain.run.id);
    expect(open?.payload.queue).toBeUndefined();
    expect(w.toolHandOutStore.get(open!.id)).toBeNull();
  });

  test('one lease takes from several queues, oldest first across them, and none it did not name', async () => {
    const w = world();
    const files = await w.runs.start({
      tenantId: TENANT,
      definition: readOne(),
      input: {},
      toolQueue: 'files',
    });
    await settled(w, files.run.id);
    const disk = await w.runs.start({
      tenantId: TENANT,
      definition: readOne(),
      input: {},
      toolQueue: 'disk',
    });
    await settled(w, disk.run.id);
    const other = await w.runs.start({
      tenantId: TENANT,
      definition: readOne(),
      input: {},
      toolQueue: 'other',
    });
    await settled(w, other.run.id);

    const leased = await lease(w, ['disk', 'files']);
    expect(leased.map((work) => [work.queue, work.interrupt.runId])).toEqual([
      ['files', files.run.id],
      ['disk', disk.run.id],
    ]);
    expect(await lease(w, 'other')).toHaveLength(1);
  });

  test('a lease takes only the tools it names, and another tenant never sees the queue', async () => {
    const w = world();
    const { run } = await w.runs.start({
      tenantId: TENANT,
      definition: readOne(),
      input: {},
      toolQueue: 'files',
    });
    await settled(w, run.id);
    expect(await lease(w, 'files', { tools: ['write_file'] })).toHaveLength(0);
    expect(
      await w.toolHandOuts.lease({
        tenantId: 'ten_other000000000000000',
        queues: ['files'],
        tools: null,
        max: 10,
        leaseMs: 60_000,
      }),
    ).toHaveLength(0);
    expect(await lease(w, 'files', { tools: ['read_file'] })).toHaveLength(1);
  });

  test('a call whose worker goes quiet goes out again once its lease runs out, and a renewed one does not', async () => {
    const w = world();
    const first = await w.runs.start({
      tenantId: TENANT,
      definition: readOne(),
      input: {},
      toolQueue: 'files',
    });
    const second = await w.runs.start({
      tenantId: TENANT,
      definition: readOne(),
      input: {},
      toolQueue: 'files',
    });
    await settled(w, first.run.id);
    await settled(w, second.run.id);
    const [quiet, busy] = await lease(w, 'files', { leaseMs: 10_000 });

    w.clock.advance(8_000);
    expect(await w.toolHandOuts.renew(TENANT, busy!.interrupt.id, 10_000)).not.toBeNull();
    w.clock.advance(5_000);
    expect((await w.sweeper.sweep()).toolCallsRequeued).toBe(1);

    const [again] = await lease(w, 'files');
    expect(again?.interrupt.id).toBe(quiet!.interrupt.id);
    expect(again?.handout).toBe(2);
    // The first worker's late answer still counts if it is the first; the second's then does not.
    expect(
      (
        await w.interrupts.resolve(
          TENANT,
          quiet!.interrupt.id,
          { outcome: 'success', output: { content: 'late' } },
          'w1',
        )
      ).applied,
    ).toBe(true);
    expect(
      (
        await w.interrupts.resolve(
          TENANT,
          quiet!.interrupt.id,
          { outcome: 'success', output: { content: 'again' } },
          'w2',
        )
      ).applied,
    ).toBe(false);
    expect(await w.toolHandOuts.renew(TENANT, quiet!.interrupt.id, 10_000)).toBeNull();
  });

  test('calls leased for a worker that went before it got them are back at once, not counted as handed out', async () => {
    const w = world();
    const { run } = await w.runs.start({
      tenantId: TENANT,
      definition: readOne(),
      input: {},
      toolQueue: 'files',
    });
    await settled(w, run.id);
    const leased = await lease(w, 'files');
    await w.toolHandOuts.requeue(leased);

    const [again] = await lease(w, 'files');
    expect(again?.interrupt.id).toBe(leased[0]!.interrupt.id);
    expect(again?.handout).toBe(1);
  });

  test('a call behind an approval waits for it, then goes to the queue', async () => {
    const w = world();
    const { run } = await w.runs.start({
      tenantId: TENANT,
      definition: readOne(readFileTool(), { approval: 'manual' }),
      input: {},
      toolQueue: 'files',
    });
    await settled(w, run.id);
    expect(await lease(w, 'files')).toHaveLength(0);

    const approval = (await w.interrupts.openUnderRoot(TENANT, run.id)).find(
      (interrupt) => interrupt.kind === 'approval',
    );
    await w.interrupts.resolve(TENANT, approval!.id, { approved: true }, 'reviewer');
    // Out once its `tool.approved` step has claimed the queue's slot.
    await settled(w, run.id);
    expect(await lease(w, 'files')).toHaveLength(1);
  });

  test('a call a worker asks to retry is off the queue until its backoff is up, then back on it', async () => {
    const w = world();
    const { run } = await w.runs.start({
      tenantId: TENANT,
      definition: readOne(),
      input: {},
      toolQueue: 'files',
    });
    await settled(w, run.id);
    const [work] = await lease(w, 'files');
    await w.interrupts.resolve(
      TENANT,
      work!.interrupt.id,
      { outcome: 'error', errorText: 'busy', retry: { maxAttempts: 3, initialDelayMs: 1_000 } },
      'worker',
    );
    expect(await lease(w, 'files')).toHaveLength(0);

    await tickTo(w, run.id);
    const [retried] = await lease(w, 'files');
    expect(retried?.interrupt.id).toBe(work!.interrupt.id);
    expect(retried?.interrupt.payload.attempt).toBe(2);
  });

  test('a cancelled run takes its queued calls with it', async () => {
    const w = world();
    const { run } = await w.runs.start({
      tenantId: TENANT,
      definition: readOne(),
      input: {},
      toolQueue: 'files',
    });
    await settled(w, run.id);
    await w.runs.cancel(TENANT, run.id, 'enough');
    await settled(w, run.id);
    expect(await lease(w, 'files')).toHaveLength(0);
  });

  test('a lease waiting on an empty queue is woken when a call is offered', async () => {
    const w = world();
    const wait = w.toolLeasePolls.arm(TENANT, ['images', 'files'], 60_000);
    let woken = false;
    void wait.ready.then(() => (woken = true));
    const { run } = await w.runs.start({
      tenantId: TENANT,
      definition: readOne(),
      input: {},
      toolQueue: 'files',
    });
    await settled(w, run.id);
    await Promise.resolve();
    expect(woken).toBe(true);
  });

  test('a push sender is handed the calls on a lease, and handed them again when it lapses', async () => {
    const sent: { tenantId: string; queue: string; calls: readonly HandedOut[] }[] = [];
    const push: ToolSender = {
      kind: 'push',
      name: 'test',
      send: async (tenantId, queue, calls) => void sent.push({ tenantId, queue, calls }),
    };
    const w = world([], { toolSender: push, toolLeaseMs: 30_000 });
    const { run } = await w.runs.start({
      tenantId: TENANT,
      definition: readOne(),
      input: {},
      toolQueue: 'files',
    });
    await settled(w, run.id);

    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ tenantId: TENANT, queue: 'files' });
    expect(sent[0]!.calls[0]?.handout).toBe(1);
    // Already out: a lease finds nothing.
    expect(await lease(w, 'files')).toHaveLength(0);

    w.clock.advance(31_000);
    await w.sweeper.sweep();
    expect(sent).toHaveLength(2);
    expect(sent[1]!.calls[0]?.handout).toBe(2);
  });

  test("workers get the higher-priority run's calls first, though it started later", async () => {
    const w = world();
    const batch = await w.runs.start({ tenantId: TENANT, definition: readOne(), input: {}, toolQueue: 'files' });
    const urgent = await w.runs.start({ tenantId: TENANT, definition: readOne(), input: {}, toolQueue: 'files', priority: 7 });
    await settled(w, batch.run.id);
    await settled(w, urgent.run.id);

    const [first] = await w.toolHandOuts.lease({ tenantId: TENANT, queues: ['files'], tools: null, max: 1, leaseMs: 60_000 });
    expect(first?.interrupt.runId).toBe(urgent.run.id);
  });

  test("`listed` drains the first queue named before the next, whatever the priorities", async () => {
    const w = world();
    const bulk = await w.runs.start({ tenantId: TENANT, definition: readOne(), input: {}, toolQueue: 'bulk', priority: 9 });
    const urgent = await w.runs.start({ tenantId: TENANT, definition: readOne(), input: {}, toolQueue: 'urgent' });
    await settled(w, bulk.run.id);
    await settled(w, urgent.run.id);

    const leased = await w.toolHandOuts.lease({ tenantId: TENANT, queues: ['urgent', 'bulk'], tools: null, max: 10, leaseMs: 60_000, order: 'listed' });
    expect(leased.map((call) => call.interrupt.runId)).toEqual([urgent.run.id, bulk.run.id]);
  });

  test('a priority outside 0 to 9, or not whole, is refused at start', async () => {
    const w = world();
    for (const priority of [-1, 10, 2.5]) {
      await expect(w.runs.start({ tenantId: TENANT, definition: readOne(), input: {}, priority })).rejects.toThrow('priority');
    }
  });

  test('a queue name that is not a plain word is refused at start', async () => {
    const w = world();
    await expect(
      w.runs.start({ tenantId: TENANT, definition: readOne(), input: {}, toolQueue: 'a.b' }),
    ).rejects.toThrow('tool queue');
    await expect(
      w.runs.start({
        tenantId: TENANT,
        definition: readOne({ ...readFileTool(), queue: 'has space' }),
        input: {},
      }),
    ).rejects.toThrow('tool queue');
  });
});

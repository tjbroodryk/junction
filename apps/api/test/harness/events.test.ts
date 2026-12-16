import { describe, expect, test } from 'bun:test';
import { TENANT, readFileTool, settled, world } from './support.js';

describe('what the harness publishes', () => {
  test('a run that parks on a tool call and finishes, in order, keyed by run', async () => {
    const w = world([
      { text: 'let me look', toolCalls: [{ toolCallId: 'c1', toolName: 'read_file', input: { path: 'a' } }] },
      { text: 'done' },
    ]);
    const { run } = await w.runs.start({
      tenantId: TENANT,
      definition: { kind: 'agent', name: 'agent', model: 'primary', tools: [readFileTool()] },
      input: 'go',
    });
    await settled(w, run.id);

    const [open] = await w.interrupts.openUnderRoot(TENANT, run.id);
    if (!open) throw new Error('expected the run to park on its tool call');
    await w.interrupts.resolve(TENANT, open.id, { outcome: 'success', output: 'contents' }, 'test');
    await settled(w, run.id);
    await w.bus.settle();

    expect(w.bus.published.map((event) => event.type)).toEqual([
      'run.created',
      'interrupt.opened',
      'run.waiting',
      'interrupt.resolved',
      'run.completed',
    ]);
    expect(new Set(w.bus.published.map((event) => event.key))).toEqual(new Set([run.id]));
    expect(w.bus.published.every((event) => event.tenantId === TENANT)).toBe(true);

    const opened = w.bus.published[1]!;
    expect(opened.payload).toMatchObject({ interruptId: open.id, kind: 'tool_call', payload: { toolName: 'read_file' } });
  });

  test('a group subscriber sees a child run finish before its parent', async () => {
    const w = world([
      { text: '', toolCalls: [{ toolCallId: 'c1', toolName: 'helper', input: { prompt: 'sum it' } }] },
      { text: 'child answer' },
      { text: 'parent done' },
    ]);
    const finished: string[] = [];
    w.bus.subscribe({
      name: 'audit',
      topics: ['run.completed'],
      delivery: 'group',
      handle: (event) => void finished.push(String(event.payload.depth)),
    });
    const { run } = await w.runs.start({
      tenantId: TENANT,
      definition: {
        kind: 'agent',
        name: 'agent',
        model: 'primary',
        tools: [{ type: 'agent', name: 'helper', description: 'Helps.', agent: { name: 'helper', model: 'primary' } }],
      },
      input: 'go',
    });
    await settled(w, run.id);
    await w.bus.settle();
    expect(finished).toEqual(['1', '0']);
  });
});

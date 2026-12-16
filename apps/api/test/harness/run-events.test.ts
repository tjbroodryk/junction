import { describe, expect, test } from 'bun:test';
import type { RunEvent, WorkflowDefinition } from '@junction/shared/v1';
import { RunEventReader } from '../../src/harness/interface/run-event.reader.js';
import { TENANT, readFileTool, settled, world } from './support.js';

const review: WorkflowDefinition = {
  kind: 'workflow',
  schemaVersion: 1,
  name: 'review',
  inputSchema: { type: 'object' },
  nodes: [{ id: 'look', type: 'llm', model: 'primary', prompt: 'Look at a.ts', tools: [readFileTool()], compaction: 'off' }],
  output: { $expr: 'nodes.look.output' },
};

describe('following a run tree', () => {
  test('a snapshot, then every run, step, interrupt and model chunk under the root, then the end', async () => {
    const w = world([{ toolCalls: [{ toolCallId: 'c1', toolName: 'read_file', input: { path: 'a.ts' } }] }, { text: 'looks fine' }]);
    const reader = new RunEventReader(w.store, w.turns, w.signals);
    const { run } = await w.runs.start({ tenantId: TENANT, definition: review, input: {} });

    const events: RunEvent[] = [];
    const following = (async () => {
      for await (const event of reader.follow(run.id)) {
        events.push(event.chunk);
        // Answer the child's tool call the moment it shows up, as a caller would.
        if (event.chunk.type === 'interrupt' && event.chunk.interrupt.kind === 'tool_call' && event.chunk.interrupt.status === 'open') {
          await w.interrupts.resolve(TENANT, event.chunk.interrupt.id, { outcome: 'success', output: 'export const a = 1' }, 'test');
        }
      }
    })();
    await settled(w, run.id);
    await following;

    const types = events.map((event) => event.type);
    expect(types).toContain('ready');
    expect(types.at(-1)).toBe('end');
    expect((events.at(-1) as Extract<RunEvent, { type: 'end' }>).run.status).toBe('completed');

    const runs = events.filter((event): event is Extract<RunEvent, { type: 'run' }> => event.type === 'run');
    const child = runs.find((event) => event.run.processKind === 'agent')?.run;
    expect(child?.parentRunId).toBe(run.id);
    expect(runs.filter((event) => event.run.id === child?.id).map((event) => event.run.status)).toContain('completed');

    const frames = events.filter((event): event is Extract<RunEvent, { type: 'frame' }> => event.type === 'frame');
    expect(frames.some((event) => event.frame.runId === run.id && event.frame.key === 'node:look')).toBe(true);
    expect(frames.some((event) => event.frame.runId === child?.id && event.frame.key === 'turn:2' && event.frame.status === 'completed')).toBe(true);

    const interrupts = events.filter((event): event is Extract<RunEvent, { type: 'interrupt' }> => event.type === 'interrupt');
    const toolCall = interrupts.filter((event) => event.interrupt.kind === 'tool_call').map((event) => event.interrupt.status);
    expect(toolCall).toEqual(['open', 'resolved']);

    // The child's answer streamed through, from the child's run.
    const text = events
      .filter((event): event is Extract<RunEvent, { type: 'chunk' }> => event.type === 'chunk' && event.runId === child?.id)
      .map((event) => (event.chunk.type === 'text-delta' ? String(event.chunk.delta) : ''))
      .join('');
    expect(text).toContain('looks fine');

    // Nothing is said twice.
    const ids = events.filter((event) => event.type === 'run').map((event) => JSON.stringify(event));
    expect(new Set(ids).size).toBe(ids.length);
  });

  test('attaching to a finished run is the snapshot and the end, without replaying its model output', async () => {
    const w = world([{ text: 'done already' }]);
    const reader = new RunEventReader(w.store, w.turns, w.signals);
    const { run } = await w.runs.start({ tenantId: TENANT, definition: { kind: 'agent', name: 'agent', model: 'primary', compaction: 'off' }, input: 'hi' });
    await settled(w, run.id);

    const events: RunEvent[] = [];
    for await (const event of reader.follow(run.id)) events.push(event.chunk);
    expect(events.map((event) => event.type)).toEqual(['run', 'frame', 'ready', 'end']);
  });
});

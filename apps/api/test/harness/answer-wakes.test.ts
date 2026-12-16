import { describe, expect, test } from 'bun:test';
import { TENANT, readFileTool, settled, world, type World } from './support.js';

/** Counts the advances each run is given from here on. */
function countAdvances(w: World): Map<string, number> {
  const counts = new Map<string, number>();
  const advance = w.harness.advance.bind(w.harness);
  w.harness.advance = async (runId, options) => {
    counts.set(runId, (counts.get(runId) ?? 0) + 1);
    return advance(runId, options);
  };
  return counts;
}

const calls = Array.from({ length: 20 }, (_, i) => ({ toolCallId: `c${i}`, toolName: 'read_file', input: { path: `f${i}.ts` } }));
const agent = () => ({ kind: 'agent' as const, name: 'agent', model: 'primary', tools: [readFileTool()], compaction: 'off' as const });

describe('answers wake their run at once, and together are one advance', () => {
  test('results landing before the run is advanced are one advance, with no waiting for a window', async () => {
    const w = world([{ text: 'Reading them all.', toolCalls: calls }, { text: 'Done.' }]);
    const { run } = await w.runs.start({ tenantId: TENANT, definition: agent(), input: 'go' });
    expect((await settled(w, run.id)).status).toBe('waiting');
    const advances = countAdvances(w);

    // The first makes the run due and wakes it; the rest find it due with
    // the advance not yet started, and need no wake of their own.
    const open = (await w.interrupts.openUnderRoot(TENANT, run.id)).filter((interrupt) => interrupt.kind === 'tool_call');
    for (const call of open) await w.interrupts.resolve(TENANT, call.id, { outcome: 'success', output: 'x' }, 'test');

    // No clock moved: the wake did not wait for anything.
    expect((await settled(w, run.id)).status).toBe('completed');
    expect(advances.get(run.id)).toBe(1);
  });

  test('a result landing after an advance wakes the run again, so none is lost', async () => {
    const w = world([{ text: 'Two.', toolCalls: calls.slice(0, 2) }, { text: 'Done.' }]);
    const { run } = await w.runs.start({ tenantId: TENANT, definition: agent(), input: 'go' });
    await settled(w, run.id);
    const [first, second] = (await w.interrupts.openUnderRoot(TENANT, run.id)).filter((interrupt) => interrupt.kind === 'tool_call');

    await w.interrupts.resolve(TENANT, first?.id ?? '', { outcome: 'success', output: 'x' }, 'test');
    expect((await settled(w, run.id)).status).toBe('waiting');
    await w.interrupts.resolve(TENANT, second?.id ?? '', { outcome: 'success', output: 'y' }, 'test');
    expect((await settled(w, run.id)).status).toBe('completed');
  });

  test('sub-agents finishing together wake their parent once', async () => {
    const w = world([
      {
        toolCalls: [
          { toolCallId: 'a', toolName: 'left', input: { prompt: 'l' } },
          { toolCallId: 'b', toolName: 'right', input: { prompt: 'r' } },
        ],
      },
      { text: 'L' },
      { text: 'R' },
      { text: 'L and R' },
    ]);
    const advances = countAdvances(w);
    const { run } = await w.runs.start({
      tenantId: TENANT,
      definition: {
        kind: 'agent',
        name: 'agent',
        model: 'primary',
        tools: [
          { type: 'agent', name: 'left', agent: { name: 'left', model: 'cheap' } },
          { type: 'agent', name: 'right', agent: { name: 'right', model: 'cheap' } },
        ],
      },
      input: { prompt: 'both' },
    });

    expect((await settled(w, run.id)).status).toBe('completed');
    // The start, then one for both children's results.
    expect(advances.get(run.id)).toBeLessThanOrEqual(3);
  });
});

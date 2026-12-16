import { beforeEach, describe, expect, test } from 'bun:test';
import { registry, resetMetrics } from '@junction/observability';
import { TENANT, readFileTool, settled, world } from './support.js';

/** The metric catalogue as recorded, on the in-memory harness. */
describe('the harness metrics', () => {
  beforeEach(resetMetrics);

  const sample = async (line: string) => (await registry().metrics()).split('\n').find((entry) => entry.startsWith(line));

  test('steps, tool calls and their results are counted as they happen', async () => {
    const w = world([{ toolCalls: [{ toolCallId: 'c1', toolName: 'read_file', input: { path: 'a' } }, { toolCallId: 'c2', toolName: 'nope', input: {} }] }, { text: 'done' }]);
    const { run } = await w.runs.start({ tenantId: TENANT, definition: { kind: 'agent', name: 'agent', model: 'primary', tools: [readFileTool()] }, input: { prompt: 'go' } });
    await settled(w, run.id);
    const [call] = await w.interrupts.openUnderRoot(TENANT, run.id);
    await w.interrupts.resolve(TENANT, call?.id ?? '', { outcome: 'success', output: 'hi' }, 'test');
    await w.interrupts.resolve(TENANT, call?.id ?? '', { outcome: 'success', output: 'again' }, 'test');
    expect((await settled(w, run.id)).status).toBe('completed');

    expect(await sample('junction_step_duration_seconds_count{step="agent.llm",outcome="completed"}')).toEndWith(' 2');
    expect(await sample('junction_step_duration_seconds_count{step="tool.dispatch",outcome="completed"}')).toEndWith(' 1');
    expect(await sample('junction_steps_in_flight')).toEndWith(' 0');
    expect(await sample('junction_tool_calls_requested_total{outcome="dispatched"}')).toEndWith(' 1');
    expect(await sample('junction_tool_calls_requested_total{outcome="unknown_tool"}')).toEndWith(' 1');
    expect(await sample('junction_tool_dispatch_delay_seconds_count{outcome="dispatched"}')).toEndWith(' 1');
    expect(await sample('junction_tool_results_total{disposition="success"}')).toEndWith(' 1');
    expect(await sample('junction_tool_results_total{disposition="late"}')).toEndWith(' 1');
  });

  test('a failing step is counted as a failure and a retry, by its classified kind', async () => {
    const w = world([{ fail: { status: 503, message: 'overloaded' } }, { text: 'done' }]);
    const { run } = await w.runs.start({ tenantId: TENANT, definition: { kind: 'agent', name: 'agent', model: 'primary' }, input: { prompt: 'go' } });
    await settled(w, run.id);
    const metrics = await registry().metrics();
    expect(metrics).toMatch(/junction_step_retries_total\{step="agent.llm",kind="[a-z_]+"\} 1/);
    expect(metrics).toMatch(/junction_step_failures_total\{step="agent.llm",kind="[a-z_]+",terminal="false"\} 1/);
    expect(metrics).toContain('junction_step_duration_seconds_count{step="agent.llm",outcome="retry"} 1');
  });
});

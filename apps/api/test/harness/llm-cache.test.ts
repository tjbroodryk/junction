import { describe, expect, test } from 'bun:test';
import type { CachePlugin, WorkflowDefinition } from '@junction/shared/v1';
import { parsePlugins } from '../../src/plugins/domain/specs.js';
import { MemoryResourceGate } from '../../src/harness/infrastructure/memory/memory-resource-gate.js';
import { TENANT, readFileTool, settled, stepFrames, world } from './support.js';

const OTHER_TENANT = 'ten_other0000000000000000';
const cache = (over: Partial<CachePlugin> = {}) => ({ cache: { kind: 'cache' as const, ...over } });
const agent = (plugins: string[] = ['cache']) => ({ kind: 'agent' as const, name: 'agent', model: 'primary', compaction: 'off' as const, plugins });
const textOf = (output: unknown) => (output as { text: string }).text;

describe('the model call cache', () => {
  test('a run with the cache plugin is answered from an identical earlier call, without calling the model or claiming capacity', async () => {
    let gate!: MemoryResourceGate;
    const w = world([{ text: 'the answer' }], { plugins: cache({ scopeFrom: ['userId'] }), gate: (clock) => (gate = new MemoryResourceGate(clock, {})) });

    const first = await w.runs.start({ tenantId: TENANT, definition: agent(), input: 'what is it?', metadata: { userId: '42' } });
    const firstDone = await settled(w, first.run.id);
    const takes = gate.log.filter((entry) => entry.kind === 'take').length;

    const second = await w.runs.start({ tenantId: TENANT, definition: agent(), input: 'what is it?', metadata: { userId: '42' } });
    const secondDone = await settled(w, second.run.id);

    expect(secondDone.status).toBe('completed');
    expect(textOf(secondDone.output)).toBe(textOf(firstDone.output));
    expect(w.model.requests).toHaveLength(1);
    expect(gate.log.filter((entry) => entry.kind === 'take')).toHaveLength(takes);
    const [turn] = await stepFrames(w, second.run.id);
    expect(turn?.output).toMatchObject({ cached: true, usage: { inputTokens: 0, outputTokens: 0 } });
    // The hit went into the second conversation like any answer.
    const messages = await w.transcript.messages(secondDone.conversationId!);
    expect(messages.at(-1)?.role).toBe('assistant');
  });

  test('a different scope, a different tenant, or no plugin is a miss', async () => {
    const w = world([{ text: 'one' }, { text: 'two' }, { text: 'three' }, { text: 'four' }], { plugins: cache({ scopeFrom: ['userId'] }) });
    const start = (tenantId: string, definition: ReturnType<typeof agent>, userId: string) =>
      w.runs.start({ tenantId, definition, input: 'same', metadata: { userId } }).then(({ run }) => settled(w, run.id));
    await start(TENANT, agent(), '1');
    await start(TENANT, agent(), '2');
    await start(OTHER_TENANT, agent(), '1');
    await start(TENANT, agent([]), '1');
    expect(w.model.requests).toHaveLength(4);
  });

  test('a run whose metadata lacks a scopeFrom key neither reads nor writes the cache', async () => {
    const w = world([{ text: 'one' }, { text: 'two' }], { plugins: cache({ scopeFrom: ['userId'] }) });
    for (const _ of [1, 2]) await w.runs.start({ tenantId: TENANT, definition: agent(), input: 'same', metadata: {} }).then(({ run }) => settled(w, run.id));
    expect(w.model.requests).toHaveLength(2);
  });

  test('a workflow llm node shares its root run\'s scope', async () => {
    const w = world([{ text: 'one' }, { text: 'two' }], { plugins: cache({ scopeFrom: ['userId'] }) });
    const summarise: WorkflowDefinition = {
      kind: 'workflow',
      schemaVersion: 1,
      name: 'summarise',
      plugins: ['cache'],
      inputSchema: { type: 'object' },
      nodes: [{ id: 'say', type: 'llm', model: 'primary', prompt: 'hello', compaction: 'off' }],
      output: { $expr: 'nodes.say.output' },
    };
    const start = (userId: string) => w.runs.start({ tenantId: TENANT, definition: summarise, input: {}, metadata: { userId } }).then(({ run }) => settled(w, run.id));
    await start('42');
    await start('42');
    expect(w.model.requests).toHaveLength(1);
    await start('7');
    expect(w.model.requests).toHaveLength(2);
  });

  test('a tool schema written with its keys in another order is the same call', async () => {
    const w = world([{ text: 'done' }], { plugins: cache() });
    const tool = readFileTool();
    const { type, properties, required, additionalProperties } = tool.inputSchema;
    const reordered = { inputSchema: { additionalProperties, required, properties, type }, description: tool.description, name: tool.name, type: tool.type };
    await w.runs.start({ tenantId: TENANT, definition: { ...agent(), tools: [tool] }, input: 'x' }).then(({ run }) => settled(w, run.id));
    await w.runs.start({ tenantId: TENANT, definition: { ...agent(), tools: [reordered] }, input: 'x' }).then(({ run }) => settled(w, run.id));
    expect(w.model.requests).toHaveLength(1);
  });

  test('a turn that called tools replays its tool calls; the caller runs them again', async () => {
    const w = world([{ toolCalls: [{ toolCallId: 'c1', toolName: 'read_file', input: { path: 'a' } }] }, { text: 'done' }], { plugins: cache() });
    const definition = { ...agent(), tools: [readFileTool()] };
    const first = await w.runs.start({ tenantId: TENANT, definition, input: 'read a' });
    await settled(w, first.run.id);
    const second = await w.runs.start({ tenantId: TENANT, definition, input: 'read a' });
    await settled(w, second.run.id);

    const open = await w.interrupts.openUnderRoot(TENANT, second.run.id);
    expect(open.map((interrupt) => interrupt.kind)).toEqual(['tool_call']);
    expect(open[0]?.payload).toMatchObject({ toolName: 'read_file', input: { path: 'a' } });
    expect(w.model.requests).toHaveLength(1);
  });

  test('a bad cache plugin is refused when the config loads', () => {
    const { problems } = parsePlugins({ ...cache({ ttlSeconds: 0 }), scoped: { kind: 'cache', scopeFrom: [''] } });
    expect(problems.map((problem) => problem.message)).toEqual([expect.stringContaining('ttlSeconds'), expect.stringContaining('scopeFrom')]);
  });

  test('entries expire, and the sweeper prunes them', async () => {
    const w = world([]);
    const turn = { chunks: [], finishReason: 'stop' as const, modelId: 'primary', inputTokens: 1, outputTokens: 1 };
    const now = new Date('2026-10-12T00:00:00Z');
    await w.cache.put(TENANT, 'k', turn, new Date(now.getTime() + 1_000));
    expect(await w.cache.get(TENANT, 'k', now)).toEqual(turn);
    expect(await w.cache.get(TENANT, 'k', new Date(now.getTime() + 1_000))).toBeNull();
    expect(await w.cache.prune(new Date(now.getTime() + 1_000), 10)).toBe(1);
  });
});

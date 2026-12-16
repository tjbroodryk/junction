import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import type { RunEvent } from '@junction/shared/v1';
import { Junction, ToolError, agent, tools } from '../src/index.js';

/**
 * A server that speaks just enough of the API: starts a run, streams its
 * events, takes answers to its tool calls, and reports the finished run.
 * The stream waits for the tool call to be answered before it ends, as the
 * real one would.
 */
function fakeServer(options: { output?: unknown; dropFirstStream?: boolean } = {}) {
  const resolutions: { path: string; body: Record<string, unknown> }[] = [];
  const started: Record<string, unknown>[] = [];
  let answered: () => void = () => {};
  const answer = new Promise<void>((resolve) => (answered = resolve));
  let streams = 0;

  const run: Record<string, unknown> = { id: 'run_1', processKind: 'agent', processName: 'researcher', status: 'running', rootRunId: 'run_1', parentRunId: null };
  const toolCall = (status: 'open' | 'resolved') => ({
    type: 'interrupt',
    interrupt: { id: 'int_1', runId: 'run_1', rootRunId: 'run_1', kind: 'tool_call', status, key: 'tool_call:c1', payload: { toolName: 'lookup', input: { q: 'junction' } } },
  });

  const fetcher = (async (url: string, init: RequestInit = {}) => {
    const path = new URL(url).pathname;
    if (init.method === 'POST' && path === '/v1/runs') {
      started.push(JSON.parse(String(init.body)));
      return Response.json(run, { status: 201 });
    }
    if (path === '/v1/runs/run_1/events') {
      streams += 1;
      const dropped = options.dropFirstStream && streams === 1;
      const encoder = new TextEncoder();
      const send = (controller: ReadableStreamDefaultController<Uint8Array>, event: unknown) =>
        controller.enqueue(encoder.encode(`id: x\ndata: ${JSON.stringify(event)}\n\n`));
      const body = new ReadableStream<Uint8Array>({
        async start(controller) {
          send(controller, { type: 'run', run });
          send(controller, toolCall('open'));
          send(controller, { type: 'ready' });
          if (dropped) return controller.close();
          await answer;
          send(controller, toolCall('resolved'));
          send(controller, { type: 'end', run: { ...run, status: 'completed' } });
          controller.close();
        },
      });
      return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
    }
    if (init.method === 'POST' && path.startsWith('/v1/interrupts/')) {
      resolutions.push({ path, body: JSON.parse(String(init.body)) });
      answered();
      return Response.json({ interrupt: toolCall('resolved').interrupt, applied: true });
    }
    if (path === '/v1/runs/run_1') {
      return Response.json({ ...run, status: 'completed', output: options.output ?? { text: 'done', messageId: 'm' } });
    }
    return new Response('not found', { status: 404 });
  }) as unknown as typeof fetch;

  return { junction: new Junction({ apiKey: 'k', fetch: fetcher }).tenant('acme'), resolutions, started, streams: () => streams };
}

describe('agents', () => {
  test('agent() builds the definition the API takes, and tools.agent turns it into a sub-agent', () => {
    const lookup = tools.direct('lookup', { input: z.object({ q: z.string() }) });
    const researcher = agent({
      name: 'researcher',
      model: 'claude-sonnet-5-5',
      system: 'You research.',
      tools: [lookup],
      output: z.object({ answer: z.number() }),
      maxTurns: 4,
      compaction: { kind: 'named', name: 'tight' },
      plugins: ['cache'],
    });
    expect(researcher.definition).toMatchObject({
      kind: 'agent',
      name: 'researcher',
      model: 'claude-sonnet-5-5',
      tools: [{ type: 'direct', name: 'lookup' }],
      outputSchema: { type: 'object', required: ['answer'] },
      maxTurns: 4,
      compaction: { kind: 'named', name: 'tight' },
      plugins: ['cache'],
    });

    const sub = tools.agent('research', researcher, { description: 'Looks things up.' });
    expect(sub.definition).toMatchObject({ type: 'agent', name: 'research', agent: { name: 'researcher', model: 'claude-sonnet-5-5', maxTurns: 4 } });
    expect(sub.definition).not.toHaveProperty('agent.kind');
    expect(tools.agent('helper', agent({ name: 'helper', model: 'cheap' })).definition).toMatchObject({ agent: { name: 'helper' } });
  });

  test('an agent name follows the workflow name rule, and junction.* is reserved', () => {
    expect(() => agent({ name: 'Support Bot', model: 'm' })).toThrow('lower-case');
    expect(() => agent({ name: 'junction.compact', model: 'm' })).toThrow('junction.');
  });

  test('runs.list filters by process name and kind', async () => {
    const urls: string[] = [];
    const fetcher = (async (url: string) => {
      urls.push(url);
      return Response.json([]);
    }) as unknown as typeof fetch;
    await new Junction({ apiKey: 'k', fetch: fetcher }).tenant('acme').runs.list({ process: 'support', kind: 'agent', status: ['completed', 'failed'] });
    expect(urls[0]).toEndWith('/v1/runs?process=support&kind=agent&status=completed%2Cfailed');
  });

  test('run answers its tool calls with their handlers, and returns the typed answer', async () => {
    const server = fakeServer({ output: { text: '{"answer":42}', structured: { answer: 42 }, messageId: 'm' } });
    const seen: unknown[] = [];
    const lookup = tools.direct('lookup', {
      input: z.object({ q: z.string() }),
      execute: async (input) => {
        seen.push(input);
        return { hits: 3 };
      },
    });
    const researcher = agent({ name: 'researcher', model: 'claude-sonnet-5-5', tools: [lookup], output: z.object({ answer: z.number() }) });

    const { output } = await server.junction.agents.run(researcher, { prompt: 'how many?' });

    expect(output.answer).toBe(42);
    expect(seen).toEqual([{ q: 'junction' }]);
    expect(server.started[0]).toMatchObject({ definition: { kind: 'agent', name: 'researcher' }, input: { prompt: 'how many?' } });
    expect(server.resolutions[0]).toEqual({
      path: '/v1/interrupts/int_1/resolve',
      body: { resolution: { outcome: 'success', output: { hits: 3 } }, resolvedBy: 'sdk' },
    });
  });

  test("a sub-agent's tools are answered too, and a ToolError asks for a retry", async () => {
    const server = fakeServer();
    const lookup = tools.direct('lookup', {
      input: z.object({ q: z.string() }),
      execute: () => {
        throw new ToolError('upstream 503', { retry: { strategy: 'exponential', initialDelayMs: 1_000 }, usage: { 'search:api': 1 } });
      },
    });
    const parent = agent({ name: 'parent', model: 'claude-sonnet-5-5', tools: [tools.agent('helper', agent({ name: 'helper', model: 'claude-haiku-4-5', tools: [lookup] }))] });

    await server.junction.agents.run(parent, { prompt: 'go' });

    expect(server.resolutions[0]?.body).toEqual({
      resolution: { outcome: 'error', errorText: 'upstream 503', retry: { strategy: 'exponential', initialDelayMs: 1_000 }, usage: { 'search:api': 1 } },
      resolvedBy: 'sdk',
    });
  });
});

describe('attach', () => {
  test('reconnects when the stream drops before the end, from a fresh snapshot', async () => {
    const server = fakeServer({ dropFirstStream: true });
    const answering = (async () => {
      // Answer by hand once, the way a UI would.
      await new Promise((resolve) => setTimeout(resolve, 20));
      await server.junction.interrupts.resolve('int_1', { outcome: 'success', output: 'ok' });
    })();

    const types: RunEvent['type'][] = [];
    for await (const event of server.junction.runs.attach('run_1')) types.push(event.type);
    await answering;

    expect(server.streams()).toBe(2);
    expect(types.filter((type) => type === 'ready')).toHaveLength(2);
    expect(types.at(-1)).toBe('end');
  });
});

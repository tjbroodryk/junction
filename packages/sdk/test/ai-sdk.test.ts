import { describe, expect, test } from 'bun:test';
import { createAgentUIStream, readUIMessageStream, type UIMessage } from 'ai';
import { z } from 'zod';
import { Junction, agent, toUiMessages, tools } from '../src/index.js';

/**
 * Just enough of junction: /v1/vercel/chat streams a run that calls
 * `lookup`, waits for it to be answered, and finishes; the events stream and
 * the resolve endpoint are what the SDK's handler answers through.
 */
function fakeJunction() {
  const chats: Record<string, unknown>[] = [];
  const resolutions: Record<string, unknown>[] = [];
  let answered: () => void = () => {};
  const answer = new Promise<void>((resolve) => (answered = resolve));
  const encoder = new TextEncoder();
  const sse = (events: unknown[], wait?: { after: number; until: Promise<void> }) =>
    new ReadableStream<Uint8Array>({
      async start(controller) {
        for (const [index, event] of events.entries()) {
          if (wait && index === wait.after) await wait.until;
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
        }
        controller.close();
      },
    });
  const toolCall = (status: string) => ({
    type: 'interrupt',
    interrupt: { id: 'int_1', runId: 'run_1', kind: 'tool_call', status, key: 'tool_call:c1', payload: { toolCallId: 'c1', toolName: 'lookup', input: { q: 'export' } } },
  });

  const fetcher = (async (url: string, init: RequestInit = {}) => {
    const path = new URL(url).pathname;
    if (path === '/v1/vercel/chat') {
      chats.push(JSON.parse(String(init.body)));
      const chunks = [
        { type: 'start', messageId: 'msg_run_1' },
        { type: 'start-step' },
        { type: 'text-start', id: 't1' },
        { type: 'text-delta', id: 't1', delta: 'Looking. ' },
        { type: 'text-end', id: 't1' },
        { type: 'tool-input-available', toolCallId: 'c1', toolName: 'lookup', input: { q: 'export' } },
        { type: 'tool-output-available', toolCallId: 'c1', output: { hits: 2 } },
        { type: 'finish-step' },
        { type: 'start-step' },
        { type: 'text-start', id: 't2' },
        { type: 'text-delta', id: 't2', delta: 'Two hits.' },
        { type: 'text-end', id: 't2' },
        { type: 'finish-step' },
        { type: 'finish', finishReason: 'stop' },
      ];
      return new Response(sse(chunks, { after: 6, until: answer }), {
        headers: { 'content-type': 'text/event-stream', 'x-junction-run-id': 'run_1', 'x-junction-conversation-id': 'cnv_1' },
      });
    }
    if (path === '/v1/runs/run_1/events') {
      return new Response(sse([toolCall('open'), { type: 'ready' }, toolCall('resolved'), { type: 'end', run: { id: 'run_1', status: 'completed' } }], { after: 2, until: answer }));
    }
    if (path === '/v1/interrupts/int_1/resolve') {
      resolutions.push(JSON.parse(String(init.body)));
      answered();
      return Response.json({ interrupt: toolCall('resolved').interrupt, applied: true });
    }
    if (path === '/v1/runs/run_1') return Response.json({ id: 'run_1', status: 'completed', output: { text: 'Looking. Two hits.', messageId: 'm' } });
    return new Response('not found', { status: 404 });
  }) as unknown as typeof fetch;

  return { junction: new Junction({ apiKey: 'k', fetch: fetcher }).tenant('acme'), chats, resolutions };
}

const lookup = tools.direct('lookup', { input: z.object({ q: z.string() }), description: 'Searches.', execute: async () => ({ hits: 2 }) });
const support = agent({ name: 'support', model: 'claude-sonnet-5-5', system: 'You help.', tools: [lookup] });

describe('a junction agent as an AI SDK agent', () => {
  test("the AI SDK's own createAgentUIStream runs it, and builds one assistant message with the tool answered", async () => {
    const server = fakeJunction();
    const uiMessages: UIMessage[] = [{ id: 'u1', role: 'user', parts: [{ type: 'text', text: 'How do I export?' }] }];

    const stream = await createAgentUIStream({
      agent: server.junction.agent(support),
      uiMessages,
      options: { resources: [{ key: 'customer:acme' }], metadata: { from: 'route' } },
    });
    let message: UIMessage | undefined;
    for await (const built of readUIMessageStream({ stream })) message = built;

    expect(message?.role).toBe('assistant');
    expect(message?.parts.find((part) => part.type === 'tool-lookup')).toMatchObject({ state: 'output-available', output: { hits: 2 } });
    const text = message?.parts.filter((part) => part.type === 'text').map((part) => (part as { text: string }).text).join('');
    expect(text).toBe('Looking. Two hits.');

    // The handler ran here and answered junction; the agent went as a definition.
    expect(server.resolutions[0]).toMatchObject({ resolution: { outcome: 'success', output: { hits: 2 } } });
    expect(server.chats[0]).toMatchObject({ agent: { name: 'support', model: 'claude-sonnet-5-5', system: 'You help.' }, messages: [{ role: 'user' }] });
    expect(server.chats[0]).not.toHaveProperty('agent.kind');
    // The AI SDK's call options carry junction's per-run ones; every tool has a handler, so it streams to the end.
    expect(server.chats[0]).toMatchObject({ resources: [{ key: 'customer:acme' }], metadata: { from: 'route' }, until: 'end' });
  });

  test('generate gives the text; stream gives a Response the route can return as it is', async () => {
    const generated = await fakeJunction().junction.agent(support).generate({ prompt: 'How do I export?' });
    expect(generated.text).toBe('Looking. Two hits.');

    const streamed = await fakeJunction().junction.agent(support).stream({ prompt: 'hi' });
    const response = streamed.toUIMessageStreamResponse();
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    expect(response.headers.get('x-junction-run-id')).toBe('run_1');
    expect(await response.text()).toContain('Two hits.');
  });

  test('model messages become UI messages with stable ids, tool results joined to their calls', () => {
    const messages = toUiMessages({
      messages: [
        { role: 'system', content: 'Be brief.' },
        { role: 'user', content: 'Find export docs' },
        { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'c1', toolName: 'lookup', input: { q: 'export' } }] },
        { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'c1', toolName: 'lookup', output: { type: 'json', value: { hits: 2 } } }] },
      ],
    });
    expect(messages.map((message) => message.role)).toEqual(['system', 'user', 'assistant']);
    expect(messages[2]?.parts[0]).toMatchObject({ type: 'tool-lookup', state: 'output-available', output: { hits: 2 } });
    // Resending the same history resends the same ids.
    expect(toUiMessages({ messages: [{ role: 'user', content: 'Find export docs' }] })[0]?.id).toBe(toUiMessages({ messages: [{ role: 'user', content: 'Find export docs' }] })[0]?.id);
  });
});

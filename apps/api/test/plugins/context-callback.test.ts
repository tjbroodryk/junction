import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import type { ContextPlugin, TurnContextRequest } from '@junction/shared/v1';
import { ErrorKinds, HarnessError } from '../../src/harness/domain/errors.js';
import { ContextCallbackClient, MAX_ANSWER_BYTES } from '../../src/plugins/infrastructure/context-callback.js';

type Answer = (body: string) => Response | Promise<Response>;

let server: ReturnType<typeof Bun.serve>;
let received: { headers: Headers; body: string }[] = [];
let answer: Answer = () => new Response('{}');

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    fetch: async (request) => {
      const body = await request.text();
      received.push({ headers: request.headers, body });
      return answer(body);
    },
  });
});
afterAll(() => server.stop(true));
beforeEach(() => {
  received = [];
});

const SECRET = 'top-secret';
const json = (body: unknown): Answer => () => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
const plugin = (over: Partial<ContextPlugin> = {}): ContextPlugin & { name: string } => ({ kind: 'context', name: 'app', url: `http://localhost:${server.port}/context`, ...over });
const request = (turn = 1, runId = 'run_1'): TurnContextRequest => ({
  tenantId: 'ten_1',
  runId,
  rootRunId: runId,
  conversationId: 'conv_1',
  process: { kind: 'agent', name: 'analyst' },
  turn,
  attempt: 1,
  model: 'primary',
  tools: ['read_file'],
  metadata: { userId: 'u1' },
  messages: [{ id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi' }] }],
});
const client = (over: { now?: () => number; memoMs?: number } = {}) => new ContextCallbackClient({ app: SECRET }, over);

async function failure(promise: Promise<unknown>): Promise<HarnessError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof HarnessError) return error;
    throw error;
  }
  throw new Error('expected a failure');
}

describe('the context callback client', () => {
  test('signs each request over its timestamp and raw body with the plugin\'s secret', async () => {
    answer = json({ after: [{ role: 'user', parts: [{ type: 'text', text: 'schema' }] }] });
    const got = await client().fetch(plugin(), request());
    expect(got.after?.[0]?.parts).toEqual([{ type: 'text', text: 'schema' }]);
    const [call] = received;
    const signature = call!.headers.get('x-junction-signature')!;
    const [t, v1] = signature.split(',').map((part) => part.split('=')[1]!);
    expect(v1).toBe(createHmac('sha256', SECRET).update(`${t}.${call!.body}`).digest('hex'));
    expect(JSON.parse(call!.body)).toEqual(request());
    expect(call!.headers.get('content-type')).toBe('application/json');
  });

  test('the steps asking for one turn make one request; a later asker, or another turn, asks again', async () => {
    answer = json({});
    let now = 1_000_000;
    const c = client({ now: () => now, memoMs: 15_000 });
    await c.fetch(plugin(), request(1));
    await c.fetch(plugin(), request(1));
    expect(received).toHaveLength(1);
    await c.fetch(plugin(), request(2));
    expect(received).toHaveLength(2);
    now += 20_000;
    await c.fetch(plugin(), request(1));
    expect(received).toHaveLength(3);
  });

  test('a failure is not kept: the next asker tries again', async () => {
    answer = () => new Response('down', { status: 500 });
    const c = client();
    const failed = await failure(c.fetch(plugin(), request()));
    expect(failed).toMatchObject({ kind: ErrorKinds.ContextUnavailable, terminal: false });
    answer = json({ system: 'ok' });
    expect(await c.fetch(plugin(), request())).toEqual({ system: 'ok' });
    expect(received).toHaveLength(2);
  });

  test('a slow endpoint, a 5xx and a 429 are retryable; a 404 and a 401 are terminal', async () => {
    answer = () => new Promise((resolve) => setTimeout(() => resolve(new Response('{}')), 300));
    expect(await failure(client().fetch(plugin({ timeoutMs: 100 }), request()))).toMatchObject({ kind: ErrorKinds.ContextUnavailable, terminal: false });
    answer = () => new Response('', { status: 429 });
    expect(await failure(client().fetch(plugin(), request()))).toMatchObject({ kind: ErrorKinds.ContextUnavailable, terminal: false });
    answer = () => new Response('', { status: 404 });
    expect(await failure(client().fetch(plugin(), request()))).toMatchObject({ kind: ErrorKinds.ContextInvalid, terminal: true });
    answer = () => new Response('', { status: 401 });
    const refused = await failure(client().fetch(plugin(), request()));
    expect(refused.message).toContain('signature');
  });

  test('an answer a turn cannot take is terminal: not JSON, an assistant message, a bad tool, too big', async () => {
    answer = () => new Response('<html>');
    expect(await failure(client().fetch(plugin(), request()))).toMatchObject({ kind: ErrorKinds.ContextInvalid, terminal: true });
    answer = json({ before: [{ role: 'assistant', parts: [{ type: 'text', text: 'I said' }] }] });
    expect((await failure(client().fetch(plugin(), request()))).message).toContain('/before/0/role');
    answer = json({ tools: [{ type: 'agent', name: 'x', agent: { name: 'x', model: 'm' } }] });
    expect((await failure(client().fetch(plugin(), request()))).message).toContain('/tools/0/type');
    answer = () => new Response(JSON.stringify({ system: 'x'.repeat(MAX_ANSWER_BYTES) }));
    expect((await failure(client().fetch(plugin(), request()))).message).toContain('bytes');
  });

  test('an empty body, or null, is a turn with no block', async () => {
    answer = () => new Response('');
    expect(await client().fetch(plugin(), request(1))).toEqual({});
    answer = () => new Response('null');
    expect(await client().fetch(plugin(), request(2))).toEqual({});
  });

  test('a plugin this install has no secret for is terminal before any request', async () => {
    answer = json({});
    const failed = await failure(new ContextCallbackClient({}).fetch(plugin(), request()));
    expect(failed).toMatchObject({ kind: ErrorKinds.ContextInvalid, terminal: true });
    expect(received).toHaveLength(0);
  });

  test('the caller\'s abort is passed through as itself', async () => {
    answer = () => new Promise((resolve) => setTimeout(() => resolve(new Response('{}')), 300));
    const controller = new AbortController();
    const pending = client().fetch(plugin(), request(), controller.signal);
    controller.abort(new Error('cancelled'));
    await expect(pending).rejects.toThrow('cancelled');
  });
});

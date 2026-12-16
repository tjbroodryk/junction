import { describe, expect, test } from 'bun:test';
import type { ContextPlugin, DirectToolDefinition, TurnContext, TurnContextRequest, UIMessage } from '@junction/shared/v1';
import { ErrorKinds, HarnessError } from '../../src/harness/domain/errors.js';
import { isTerminalRun, type Run } from '../../src/harness/domain/run.js';
import type { TurnContextFetcher } from '../../src/plugins/application/turn-context-fetcher.js';
import { TENANT, readFileTool, settled, stepFrames, tickTo, world, type World } from './support.js';

/** The caller's endpoint, as the harness sees it: answers each turn's request, and remembers them. */
class Endpoint implements TurnContextFetcher {
  readonly requests: TurnContextRequest[] = [];
  constructor(public answer: (request: TurnContextRequest) => TurnContext | Promise<TurnContext>) {}
  async fetch(_plugin: ContextPlugin & { name: string }, request: TurnContextRequest): Promise<TurnContext> {
    this.requests.push(request);
    return this.answer(request);
  }
}

const msg = (text: string, role: 'user' | 'system' = 'user'): UIMessage => ({ id: 'given', role, parts: [{ type: 'text', text }] });
const textOf = (message: UIMessage): string =>
  message.parts
    .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
    .map((part) => part.text)
    .join('');
const plugins = (over: Partial<ContextPlugin> = {}) => ({ app: { kind: 'context' as const, url: 'https://app.internal/ctx', ...over } });
const agent = (over: Record<string, unknown> = {}) => ({ kind: 'agent' as const, name: 'agent', model: 'primary', plugins: ['app'], compaction: 'off' as const, ...over });
const sqlTool: DirectToolDefinition = {
  type: 'direct',
  name: 'run_query',
  description: 'Runs SQL.',
  inputSchema: { type: 'object', properties: { sql: { type: 'string' } }, required: ['sql'], additionalProperties: false },
};

async function answerCall(w: World, runId: string, output: unknown = 'ok'): Promise<Run> {
  const [open] = await w.interrupts.openUnderRoot(TENANT, runId);
  await w.interrupts.resolve(TENANT, open!.id, { outcome: 'success', output }, 'test');
  return settled(w, runId);
}

/** Through every retry wait to the run's end. */
async function finished(w: World, runId: string): Promise<Run> {
  let run = await settled(w, runId);
  for (let i = 0; i < 20 && !isTerminalRun(run.status); i += 1) run = await tickTo(w, runId);
  return run;
}

describe('the context plugin', () => {
  test('each turn is sent what the endpoint answers for it, with the conversation in the request; nothing is stored', async () => {
    const endpoint = new Endpoint((request) => ({ after: [msg(`Schema v${request.turn}`)] }));
    const w = world([{ toolCalls: [{ toolCallId: 'c1', toolName: 'read_file', input: { path: 'a' } }] }, { text: 'done' }], { plugins: plugins(), contextFetcher: endpoint });
    const { run } = await w.runs.start({
      tenantId: TENANT,
      definition: agent({ tools: [readFileTool()], system: 'Be brief.' }),
      input: 'read a',
      metadata: { userId: 'u1' },
    });
    await settled(w, run.id);
    const done = await answerCall(w, run.id, 'export const a = 1');
    expect(done.status).toBe('completed');

    const [first, second] = w.model.requests;
    expect(first?.messages.map(textOf)).toEqual(['read a', 'Schema v1']);
    expect(second?.messages.map((message) => message.role)).toEqual(['user', 'assistant', 'user']);
    expect(textOf(second!.messages.at(-1)!)).toBe('Schema v2');

    const ask = endpoint.requests.find((request) => request.turn === 1);
    expect(ask).toMatchObject({
      tenantId: TENANT,
      runId: run.id,
      rootRunId: run.id,
      conversationId: done.conversationId,
      process: { kind: 'agent', name: 'agent' },
      attempt: 1,
      model: 'primary',
      system: 'Be brief.',
      tools: ['read_file'],
      metadata: { userId: 'u1' },
    });
    expect(ask?.messages?.map((message) => message.role)).toEqual(['user']);
    const later = endpoint.requests.find((request) => request.turn === 2);
    expect(later?.messages?.map((message) => message.role)).toEqual(['user', 'assistant']);
    expect(new Set(endpoint.requests.map((request) => request.turn))).toEqual(new Set([1, 2]));

    const stored = await w.transcript.messages(done.conversationId as string);
    expect(stored.map(textOf).join(' ')).not.toContain('Schema');
    const [turn] = await stepFrames(w, run.id);
    expect(turn?.output).toMatchObject({ context: { source: 'callback', messages: 1 } });
    expect((turn!.output as { context: { ms: number; hash: string } }).context.hash).toHaveLength(16);
  });

  test('send.messages: none carries no conversation; recent carries the tail', async () => {
    const none = new Endpoint(() => ({}));
    const w1 = world([{ text: 'hi' }], { plugins: plugins({ send: { messages: 'none' } }), contextFetcher: none });
    await w1.runs.start({ tenantId: TENANT, definition: agent(), input: 'hello' }).then(({ run }) => settled(w1, run.id));
    expect(none.requests[0]?.messages).toBeUndefined();

    const recent = new Endpoint(() => ({}));
    const w2 = world([{ toolCalls: [{ toolCallId: 'c1', toolName: 'read_file', input: { path: 'a' } }] }, { text: 'done' }], {
      plugins: plugins({ send: { messages: { recent: 1 } } }),
      contextFetcher: recent,
    });
    const { run } = await w2.runs.start({ tenantId: TENANT, definition: agent({ tools: [readFileTool()] }), input: 'read a' });
    await settled(w2, run.id);
    await answerCall(w2, run.id);
    const second = recent.requests.find((request) => request.turn === 2);
    expect(second?.messages?.map((message) => message.role)).toEqual(['assistant']);
  });

  test('the definition\'s own context comes first, the endpoint\'s after it', async () => {
    const endpoint = new Endpoint(() => ({ system: 'Also: be kind.', before: [msg('From the endpoint')] }));
    const w = world([{ text: 'hi' }], { plugins: plugins(), contextFetcher: endpoint });
    const { run } = await w.runs.start({
      tenantId: TENANT,
      definition: agent({ system: 'Be brief.', context: { system: 'Use names.', before: [msg('From the definition')] } }),
      input: 'hello',
    });
    await settled(w, run.id);
    const [request] = w.model.requests;
    expect(request?.system).toBe('Be brief.\n\nUse names.\n\nAlso: be kind.');
    expect(request?.messages.map(textOf)).toEqual(['From the definition', 'From the endpoint', 'hello']);
    const [turn] = await stepFrames(w, run.id);
    expect(turn?.output).toMatchObject({ context: { source: 'both', messages: 2 } });
  });

  test('onError: skip goes on without the block and says so', async () => {
    const endpoint = new Endpoint(() => {
      throw HarnessError.retryable(ErrorKinds.ContextUnavailable, 'down');
    });
    const w = world([{ text: 'hi' }], { plugins: plugins({ onError: 'skip' }), contextFetcher: endpoint });
    const { run } = await w.runs.start({ tenantId: TENANT, definition: agent(), input: 'hello' });
    expect((await settled(w, run.id)).status).toBe('completed');
    expect(w.model.requests[0]?.messages.map(textOf)).toEqual(['hello']);
    const [turn] = await stepFrames(w, run.id);
    expect(turn?.output).toMatchObject({ context: { source: 'skipped', messages: 0 } });
  });

  test('onError: fail retries the turn until the endpoint answers', async () => {
    const endpoint = new Endpoint(() => {
      throw HarnessError.retryable(ErrorKinds.ContextUnavailable, 'down');
    });
    const w = world([{ text: 'hi' }], { plugins: plugins(), contextFetcher: endpoint });
    const { run } = await w.runs.start({ tenantId: TENANT, definition: agent(), input: 'hello' });
    await settled(w, run.id);
    const [turn] = await stepFrames(w, run.id);
    expect(turn).toMatchObject({ key: 'turn:1', status: 'retry_wait' });
    expect(w.model.requests).toHaveLength(0);

    endpoint.answer = () => ({ after: [msg('late but here')] });
    expect((await finished(w, run.id)).status).toBe('completed');
    expect(w.model.requests[0]?.messages.map(textOf)).toEqual(['hello', 'late but here']);
  });

  test('tools the endpoint offers are offered to the model, handed out when called, and recorded on the turn', async () => {
    const endpoint = new Endpoint((request) => (request.turn === 1 ? { before: [msg('Skill: sql')], tools: [sqlTool] } : {}));
    const w = world([{ toolCalls: [{ toolCallId: 'q1', toolName: 'run_query', input: { sql: 'select 1' } }] }, { text: 'one row' }], {
      plugins: plugins(),
      contextFetcher: endpoint,
    });
    const { run } = await w.runs.start({ tenantId: TENANT, definition: agent({ tools: [readFileTool()] }), input: 'count rows' });
    const waiting = await settled(w, run.id);
    expect(waiting.status).toBe('waiting');
    expect(w.model.requests[0]?.tools.map((tool) => tool.name)).toEqual(['read_file', 'run_query']);

    const [open] = await w.interrupts.openUnderRoot(TENANT, run.id);
    expect(open).toMatchObject({ kind: 'tool_call', payload: { toolName: 'run_query', input: { sql: 'select 1' } } });
    const frames = await stepFrames(w, run.id);
    expect(frames[0]?.output).toMatchObject({ context: { source: 'callback', tools: [{ name: 'run_query' }] } });
    expect(frames[1]?.input).toMatchObject({ tools: [{ name: 'run_query' }] });

    const done = await answerCall(w, run.id, [{ count: 1 }]);
    expect(done.status).toBe('completed');
    // Turn 2's endpoint answer offered nothing: the definition's tools alone.
    expect(w.model.requests[1]?.tools.map((tool) => tool.name)).toEqual(['read_file']);
  });

  test('a tool named like one of the definition\'s is refused, terminal', async () => {
    const endpoint = new Endpoint(() => ({ tools: [{ ...sqlTool, name: 'read_file' }] }));
    const w = world([{ text: 'never' }], { plugins: plugins(), contextFetcher: endpoint });
    const { run } = await w.runs.start({ tenantId: TENANT, definition: agent({ tools: [readFileTool()] }), input: 'go' });
    const done = await finished(w, run.id);
    expect(done.status).toBe('failed');
    const [turn] = await stepFrames(w, run.id);
    expect(turn?.error).toMatchObject({ kind: ErrorKinds.ContextInvalid, terminal: true });
    expect(w.model.requests).toHaveLength(0);
  });

  test('the block is out of the cache key unless the plugin says include', async () => {
    let n = 0;
    const stamped = () =>
      new Endpoint(() => {
        n += 1;
        return { after: [msg(`stamp ${n}`)] };
      });

    const cached = agent({ plugins: ['app', 'cache'] });
    const ignoring = world([{ text: 'cached' }], { plugins: { ...plugins(), cache: { kind: 'cache' } }, contextFetcher: stamped() });
    for (const _ of [1, 2]) await ignoring.runs.start({ tenantId: TENANT, definition: cached, input: 'same' }).then(({ run }) => settled(ignoring, run.id));
    expect(ignoring.model.requests).toHaveLength(1);

    const including = world([{ text: 'one' }, { text: 'two' }], { plugins: { ...plugins({ cacheKey: 'include' }), cache: { kind: 'cache' } }, contextFetcher: stamped() });
    for (const _ of [1, 2]) await including.runs.start({ tenantId: TENANT, definition: cached, input: 'same' }).then(({ run }) => settled(including, run.id));
    expect(including.model.requests).toHaveLength(2);
  });

  test('a run that names a context plugin on an install with no callback client fails its turn', async () => {
    const w = world([{ text: 'never' }], { plugins: plugins() });
    const { run } = await w.runs.start({ tenantId: TENANT, definition: agent(), input: 'go' });
    expect((await finished(w, run.id)).status).toBe('failed');
  });
});

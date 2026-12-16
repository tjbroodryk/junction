import { describe, expect, test } from 'bun:test';
import type { VercelChatBody } from '@junction/shared/v1';
import type { UIMessage, UIMessageChunk } from 'ai';
import type { Response } from 'express';
import { RunEventReader } from '../../src/harness/interface/run-event.reader.js';
import { VercelController } from '../../src/harness/interface/vercel.controller.js';
import { TENANT, readFileTool, world, type World } from './support.js';

/** What `useChat` would read off one response: the chunks, and the headers. */
interface Reply {
  chunks: UIMessageChunk[];
  headers: Record<string, string>;
  status: number;
  /** A response that was not a stream. */
  json?: unknown;
}

/** Posts as DefaultChatTransport would, and reads the whole SSE response. */
async function post(w: World, body: VercelChatBody): Promise<Reply> {
  const controller = new VercelController(w.chats, w.runs, new RunEventReader(w.store, w.turns, w.signals));
  const written: string[] = [];
  const headers: Record<string, string> = {};
  let status = 200;
  let json: unknown;
  const res = {
    destroyed: false,
    writableEnded: false,
    on: () => res,
    status: (code: number) => {
      status = code;
      return res;
    },
    json: (value: unknown) => {
      json = value;
      res.writableEnded = true;
    },
    setHeader: (name: string, value: string) => (headers[name] = value),
    flushHeaders: () => undefined,
    write: (text: string) => written.push(text),
    end: () => {
      res.writableEnded = true;
    },
  };
  const replying = controller.chat({ tenantId: { value: TENANT } } as never, body, res as unknown as Response);
  // The run is driven by the local scheduler while the response streams.
  await Promise.all([replying, w.scheduler.settle()]);
  const chunks = written
    .flatMap((block) => block.split('\n'))
    .filter((line) => line.startsWith('data: ') && line !== 'data: [DONE]')
    .map((line) => JSON.parse(line.slice(6)) as UIMessageChunk);
  return { chunks, headers, status, ...(json !== undefined ? { json } : {}) };
}

const user = (id: string, text: string): UIMessage => ({ id, role: 'user', parts: [{ type: 'text', text }] });
const agent = { name: 'chat', model: 'primary', tools: [readFileTool()], compaction: 'off' as const };

describe('/v1/vercel/chat as a useChat backend', () => {
  test('a browser-side tool: the stream stops at the call, the re-posted output continues the same run and message', async () => {
    const w = world([{ toolCalls: [{ toolCallId: 'c1', toolName: 'read_file', input: { path: 'a.ts' } }] }, { text: 'It holds one constant.' }]);

    const first = await post(w, { id: 'chat-1', agent, messages: [user('u1', 'What is in a.ts?')] });
    expect(first.chunks.at(-1)).toMatchObject({ type: 'finish', finishReason: 'tool-calls' });
    const call = first.chunks.find((chunk) => chunk.type === 'tool-input-available');
    expect(call).toMatchObject({ toolCallId: 'c1', toolName: 'read_file' });
    const messageId = (first.chunks[0] as { messageId: string }).messageId;

    // What useChat sends after addToolResult: the assistant message, its tool part answered.
    const answered: UIMessage = { id: messageId, role: 'assistant', parts: [{ type: 'tool-read_file', toolCallId: 'c1', state: 'output-available', input: { path: 'a.ts' }, output: 'export const a = 1' } as never] };
    const second = await post(w, { id: 'chat-1', agent, messages: [user('u1', 'What is in a.ts?'), answered] });

    expect(second.headers['x-junction-run-id']).toBe(first.headers['x-junction-run-id']);
    expect(second.chunks[0]).toMatchObject({ type: 'start', messageId });
    expect(second.chunks).toContainEqual({ type: 'tool-output-available', toolCallId: 'c1', output: 'export const a = 1' });
    expect(second.chunks.at(-1)).toMatchObject({ type: 'finish', finishReason: 'stop' });
    const text = second.chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => (chunk as { delta: string }).delta).join('');
    expect(text).toContain('It holds one constant.');
  });

  test('the next user message in the same chat is a new run in the same conversation', async () => {
    const w = world([{ text: 'Hello.' }, { text: 'Still here.' }]);
    const first = await post(w, { id: 'chat-2', agent: { name: 'chat', model: 'primary', compaction: 'off' }, messages: [user('u1', 'hi')] });
    const firstMessage = { id: (first.chunks[0] as { messageId: string }).messageId, role: 'assistant' as const, parts: [{ type: 'text' as const, text: 'Hello.' }] };
    const second = await post(w, { id: 'chat-2', agent: { name: 'chat', model: 'primary', compaction: 'off' }, messages: [user('u1', 'hi'), firstMessage, user('u2', 'again?')] });

    expect(second.headers['x-junction-conversation-id']).toBe(first.headers['x-junction-conversation-id']);
    expect(second.headers['x-junction-run-id']).not.toBe(first.headers['x-junction-run-id']);
    // The model saw the stored history once: two user messages and the first answer, not a copy of it.
    const seen = w.model.requests[1]!.messages.map((message) => message.role);
    expect(seen).toEqual(['user', 'assistant', 'user']);
  });

  test('an approval policy and resource keys ride along as extra properties', async () => {
    const w = world([{ toolCalls: [{ toolCallId: 'c1', toolName: 'read_file', input: { path: 'a.ts' } }] }, { text: 'Done.' }]);
    const body = (messages: UIMessage[]): VercelChatBody => ({
      id: 'chat-3',
      agent,
      messages,
      approval: { mode: 'manual' },
      resources: [{ key: 'customer:acme' }],
      metadata: { from: 'test' },
    });

    const asked = await post(w, body([user('u1', 'read a.ts')]));
    const request = asked.chunks.find((chunk) => chunk.type === 'tool-approval-request') as { approvalId: string } | undefined;
    expect(request).toBeDefined();
    expect(asked.chunks.at(-1)).toMatchObject({ type: 'finish', finishReason: 'tool-calls' });

    const runId = asked.headers['x-junction-run-id']!;
    const run = await w.store.getRun(runId);
    expect(run?.definition).toMatchObject({ approval: { mode: 'manual' }, resources: [{ key: 'customer:acme' }] });
    expect(run?.metadata).toEqual({ from: 'test' });

    // addToolApprovalResponse: the part comes back approval-responded. The call is then the browser's to run.
    const messageId = (asked.chunks[0] as { messageId: string }).messageId;
    const approved: UIMessage = {
      id: messageId,
      role: 'assistant',
      parts: [{ type: 'tool-read_file', toolCallId: 'c1', state: 'approval-responded', input: { path: 'a.ts' }, approval: { id: request!.approvalId, approved: true } } as never],
    };
    const cleared = await post(w, body([user('u1', 'read a.ts'), approved]));
    expect(cleared.chunks.at(-1)).toMatchObject({ type: 'finish', finishReason: 'tool-calls' });

    const answered: UIMessage = { ...approved, parts: [{ type: 'tool-read_file', toolCallId: 'c1', state: 'output-available', input: { path: 'a.ts' }, output: 'ok' } as never] };
    const done = await post(w, body([user('u1', 'read a.ts'), answered]));
    expect(done.chunks.at(-1)).toMatchObject({ type: 'finish', finishReason: 'stop' });
    expect((await w.store.getRun(runId))?.status).toBe('completed');
  });

  test('a re-post while a run waits, answering nothing and saying nothing new, is refused', async () => {
    const w = world([{ toolCalls: [{ toolCallId: 'c1', toolName: 'read_file', input: { path: 'a.ts' } }] }]);
    await post(w, { id: 'chat-4', agent, messages: [user('u1', 'read a.ts')] });
    await expect(post(w, { id: 'chat-4', agent, messages: [user('u1', 'read a.ts')] })).rejects.toThrow('still in progress');
  });

  test('a new message while a run waits is queued: 202, no stream, and the next run reads it', async () => {
    const w = world([{ toolCalls: [{ toolCallId: 'c1', toolName: 'read_file', input: { path: 'a.ts' } }] }, { text: 'one constant' }, { text: 'and b is empty' }]);
    const first = await post(w, { id: 'chat-5', agent, messages: [user('u1', 'read a.ts')] });
    const runId = first.headers['x-junction-run-id'];

    const queued = await post(w, { id: 'chat-5', agent, messages: [user('u1', 'read a.ts'), user('u2', 'then b.ts')] });
    expect(queued.status).toBe(202);
    expect(queued.chunks).toEqual([]);
    expect(queued.json).toMatchObject({ created: true, runId, message: { mode: 'queue', message: { id: 'u2' } } });
    // Posted again, as a stateless client would with the whole history, it is the same message.
    const again = await post(w, { id: 'chat-5', agent, messages: [user('u1', 'read a.ts'), user('u2', 'then b.ts')] });
    expect(again.json).toMatchObject({ created: false });
  });

  test('a message sent now stops the run and streams the one that reads it', async () => {
    const w = world([{ toolCalls: [{ toolCallId: 'c1', toolName: 'read_file', input: { path: 'a.ts' } }] }, { text: 'reading b instead' }]);
    const first = await post(w, { id: 'chat-6', agent, messages: [user('u1', 'read a.ts')] });
    const stopped = first.headers['x-junction-run-id'];

    const now = await post(w, { id: 'chat-6', agent, mode: 'now', until: 'end', messages: [user('u1', 'read a.ts'), user('u2', 'no, b.ts')] });
    expect(now.headers['x-junction-run-id']).not.toBe(stopped);
    expect((await w.store.getRun(String(stopped)))?.status).toBe('cancelled');
    expect(now.chunks.at(-1)).toMatchObject({ type: 'finish', finishReason: 'stop' });
    expect(now.chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => (chunk as { delta: string }).delta).join('')).toBe('reading b instead ');
  });
});

describe('what a continued chat may post', () => {
  const plain = { name: 'chat', model: 'primary', compaction: 'off' as const };
  const roles = (messages: { role: string }[]) => messages.map((message) => message.role);

  test('the newest message alone continues the conversation the same as the whole history', async () => {
    const w = world([{ text: 'Hello.' }, { text: 'Still here.' }, { text: 'And again.' }]);
    const first = await post(w, { id: 'chat-5', agent: plain, messages: [user('u1', 'hi')] });
    const assistant = { id: (first.chunks[0] as { messageId: string }).messageId, role: 'assistant' as const, parts: [{ type: 'text' as const, text: 'Hello.' }] };

    // prepareSendMessagesRequest slicing to the last message.
    const second = await post(w, { id: 'chat-5', agent: plain, messages: [user('u2', 'again?')] });
    expect(second.headers['x-junction-conversation-id']).toBe(first.headers['x-junction-conversation-id']);
    expect(roles(w.model.requests[1]!.messages)).toEqual(['user', 'assistant', 'user']);

    // useChat's default: everything so far.
    const third = await post(w, { id: 'chat-5', agent: plain, messages: [user('u1', 'hi'), assistant, user('u2', 'again?'), user('u3', 'once more')] });
    expect(third.headers['x-junction-conversation-id']).toBe(first.headers['x-junction-conversation-id']);
    expect(roles(w.model.requests[2]!.messages)).toEqual(['user', 'assistant', 'user', 'assistant', 'user']);
    const stored = await w.transcript.messages(first.headers['x-junction-conversation-id']!);
    expect(stored.filter((message) => message.role === 'user').map((message) => message.id)).toEqual(['u1', 'u2', 'u3']);
  });

  test('a message placed before a stored one is a diverged history, refused with the stored ids', async () => {
    const w = world([{ text: 'Hello.' }]);
    const first = await post(w, { id: 'chat-6', agent: plain, messages: [user('u1', 'hi')] });
    const conversationId = first.headers['x-junction-conversation-id']!;
    const before = await w.transcript.messages(conversationId);

    const diverged = post(w, { id: 'chat-6', agent: plain, messages: [user('u0', 'inserted'), user('u1', 'hi'), user('u2', 'next')] });
    await expect(diverged).rejects.toMatchObject({ code: 'conversation_diverged', storedMessageIds: before.map((message) => message.id) });
    expect(await w.transcript.messages(conversationId)).toEqual(before);
    expect(w.model.requests).toHaveLength(1);
  });

  test('context on the body is sent with every turn of that run and never stored', async () => {
    const w = world([{ text: 'Hello Ada.' }]);
    const facts: UIMessage = { id: 'facts', role: 'user', parts: [{ type: 'text', text: 'The user is called Ada.' }] };
    const reply = await post(w, { id: 'chat-8', agent: plain, messages: [user('u1', 'hi')], context: { before: [facts], system: 'Use their name.' } });
    const request = w.model.requests[0]!;
    expect(request.system).toBe('Use their name.');
    expect(request.messages[0]?.id.startsWith('msg_ctx_')).toBe(true);
    expect(request.messages.map((message) => message.id).slice(1)).toEqual(['u1']);
    expect(roles(request.messages)).toEqual(['user', 'user']);
    const stored = await w.transcript.messages(reply.headers['x-junction-conversation-id']!);
    expect(roles(stored)).toEqual(['user', 'assistant']);
    expect(stored.map((message) => message.id)).not.toContain('facts');
    expect((await w.store.getRun(reply.headers['x-junction-run-id']!))?.definition).toMatchObject({ context: { system: 'Use their name.' } });
  });

  test('a posted assistant message with a fresh id is ignored on a continued conversation', async () => {
    const w = world([{ text: 'Hello.' }, { text: 'Again.' }]);
    const first = await post(w, { id: 'chat-7', agent: plain, messages: [user('u1', 'hi')] });
    const forged = { id: 'not-ours', role: 'assistant' as const, parts: [{ type: 'text' as const, text: 'I said something else.' }] };
    await post(w, { id: 'chat-7', agent: plain, messages: [user('u1', 'hi'), forged, user('u2', 'again?')] });
    const stored = await w.transcript.messages(first.headers['x-junction-conversation-id']!);
    expect(stored.map((message) => message.id)).not.toContain('not-ours');
    expect(roles(w.model.requests[1]!.messages)).toEqual(['user', 'assistant', 'user']);
  });
});

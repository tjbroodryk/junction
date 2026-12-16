import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import 'reflect-metadata';
import { isToolUIPart } from 'ai';
import type { INestApplication } from '@nestjs/common';
import type { ConversationDetail, RunDetail, SendMessageResult, UIMessage, Interrupt as WireInterrupt } from '@junction/shared/v1';
import { TEST_URL, closeTestPool, truncateAll } from '../support/database.js';
import { SERVICE_KEY, serviceHeaders } from '../support/service.js';

/**
 * Messages sent to a conversation while its run goes, over HTTP and on
 * Postgres: the sends, the follow-up started as a run ends, and the locks
 * and transactions that keep the two from both starting one.
 */
describe('messages sent to a conversation', () => {
  let app: INestApplication;
  let base = '';

  const call = async <T>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> => {
    const response = await fetch(`${base}/v1${path}`, {
      method,
      headers: serviceHeaders('messages'),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: (text ? JSON.parse(text) : undefined) as T };
  };

  // Calls a tool, then answers; the last turn repeats, so every later run answers.
  const agent = {
    kind: 'agent',
    name: 'reader',
    model: 'synthetic-fast',
    compaction: 'off',
    tools: [{ type: 'direct', name: 'read_file', description: 'Reads a file.', inputSchema: { type: 'object', properties: { path: { type: 'string' } } } }],
    settings: {
      providerOptions: {
        synthetic: { ttftMs: 0, tokensPerSecond: 100_000, turns: [{ toolCalls: [{ toolName: 'read_file', input: { path: 'a' } }], finishReason: 'tool-calls' }, { text: 'done' }] },
      },
    },
  };
  const user = (text: string): Omit<UIMessage, 'id'> => ({ role: 'user', parts: [{ type: 'text', text }] });

  const waiting = async () => {
    const started = await call<RunDetail>('POST', '/runs', { definition: agent, input: 'read a' });
    expect(started.status).toBe(201);
    const run = await until(started.body.id, (detail) => detail.status === 'waiting');
    const interrupts = (await call<WireInterrupt[]>('GET', `/runs/${run.id}/interrupts`)).body;
    return { run, conversationId: String(run.conversationId), call: interrupts.find((interrupt) => interrupt.kind === 'tool_call' && interrupt.status === 'open') };
  };

  const until = async (runId: string, done: (run: RunDetail) => boolean): Promise<RunDetail> => {
    for (let tries = 0; tries < 200; tries += 1) {
      const { status, body } = await call<RunDetail>('GET', `/runs/${runId}`);
      if (status === 200 && done(body)) return body;
      await Bun.sleep(25);
    }
    throw new Error(`run ${runId} never got there`);
  };

  beforeAll(async () => {
    await truncateAll();
    Object.assign(process.env, { DATABASE_URL: TEST_URL, JUNCTION_SCHEDULER: 'local', JUNCTION_EVENT_BUS: 'memory', JUNCTION_API_KEY: SERVICE_KEY });
    const { NestFactory } = await import('@nestjs/core');
    const { AppModule } = await import('../../src/app.module.js');
    app = await NestFactory.create(AppModule.forRoot(), { logger: false });
    app.setGlobalPrefix('v1');
    await app.listen(0);
    base = (await app.getUrl()).replace('[::1]', 'localhost');
  });

  afterAll(async () => {
    await app?.close();
    await closeTestPool();
  });

  test('a queued message waits, shows as pending, and is read by the run started as this one ends', async () => {
    const { run, conversationId, call: tool } = await waiting();
    const sent = await call<SendMessageResult>('POST', `/conversations/${conversationId}/messages`, { message: user('then b') });
    expect(sent.status).toBe(202);
    expect(sent.body).toMatchObject({ created: true, runId: run.id, message: { mode: 'queue', seq: 1, deliveredAt: null } });
    expect((await call<ConversationDetail>('GET', `/conversations/${conversationId}`)).body.pendingMessages.map((message) => message.id)).toEqual([sent.body.message.id]);

    expect((await call('POST', `/interrupts/${tool?.id}/resolve`, { resolution: { outcome: 'success', output: 'hi' } })).status).toBe(200);
    await until(run.id, (detail) => detail.status === 'completed');
    const runs = (await call<RunDetail[]>('GET', '/runs?limit=10')).body.filter((other) => other.conversationId === conversationId);
    const next = runs.find((other) => other.id !== run.id);
    expect(next).toBeDefined();
    expect((await until(String(next?.id), (detail) => detail.status === 'completed')).metadata).toMatchObject({ fromInbox: true, after: run.id });

    const messages = (await call<UIMessage[]>('GET', `/conversations/${conversationId}/messages`)).body;
    expect(messages.map((message) => message.role)).toEqual(['user', 'assistant', 'assistant', 'user', 'assistant']);
    expect(messages[3]?.id).toBe(sent.body.message.message.id);
    expect((await call<ConversationDetail>('GET', `/conversations/${conversationId}`)).body.pendingMessages).toEqual([]);
  });

  test('a message sent now cancels the run and the one it names reads it', async () => {
    const { run, conversationId } = await waiting();
    const sent = await call<SendMessageResult>('POST', `/conversations/${conversationId}/messages`, { message: user('stop, read b'), mode: 'now' });
    expect(sent.status).toBe(202);
    expect(sent.body.runId).not.toBe(run.id);
    await until(run.id, (detail) => detail.status === 'cancelled');
    await until(String(sent.body.runId), (detail) => detail.status === 'completed');

    const messages = (await call<UIMessage[]>('GET', `/conversations/${conversationId}/messages`)).body;
    const cancelledCall = messages[1]?.parts.find(isToolUIPart) as { state: string } | undefined;
    expect(cancelledCall?.state).toBe('output-error');
    expect(messages.at(-2)?.parts[0]).toMatchObject({ text: 'stop, read b' });
  });

  test('a steered message is read by the run going, at its next turn', async () => {
    const { run, conversationId, call: tool } = await waiting();
    const sent = await call<SendMessageResult>('POST', `/conversations/${conversationId}/messages`, { message: user('mention b too'), mode: 'steer' });
    expect(sent.body.runId).toBe(run.id);
    await call('POST', `/interrupts/${tool?.id}/resolve`, { resolution: { outcome: 'success', output: 'hi' } });
    await until(run.id, (detail) => detail.status === 'completed');
    const frames = (await call<{ key: string }[]>('GET', `/runs/${run.id}/frames`)).body.map((frame) => frame.key);
    expect(frames).toContain('turn:2:deliver');
    expect((await call<RunDetail[]>('GET', '/runs?limit=20')).body.filter((other) => other.conversationId === conversationId)).toHaveLength(1);
  });

  test('a queued message can be taken back; once delivered it is a 409', async () => {
    const { conversationId } = await waiting();
    const sent = await call<SendMessageResult>('POST', `/conversations/${conversationId}/messages`, { message: user('never mind') });
    expect((await call('DELETE', `/conversations/${conversationId}/messages/${sent.body.message.id}`)).status).toBe(204);
    expect((await call('DELETE', `/conversations/${conversationId}/messages/${sent.body.message.id}`)).status).toBe(404);

    const steered = await call<SendMessageResult>('POST', `/conversations/${conversationId}/messages`, { message: user('noted'), mode: 'now' });
    await until(String(steered.body.runId), (detail) => detail.status === 'completed');
    expect((await call('DELETE', `/conversations/${conversationId}/messages/${steered.body.message.id}`)).status).toBe(409);
  });

  test('a conversation nothing has run on needs the agent', async () => {
    const created = await call<{ id: string }>('POST', '/conversations', {});
    expect((await call('POST', `/conversations/${created.body.id}/messages`, { message: user('hi') })).status).toBe(422);
    const sent = await call<SendMessageResult>('POST', `/conversations/${created.body.id}/messages`, { message: user('hi'), agent: { ...agent, kind: undefined } });
    expect(sent.status).toBe(202);
    await until(String(sent.body.runId), (detail) => detail.status === 'waiting');
  });
});

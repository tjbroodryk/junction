import { describe, expect, test } from 'bun:test';
import type { AgentDefinition, UIMessage } from '@junction/shared/v1';
import { isToolUIPart } from 'ai';
import { inboxRunId } from '../../src/harness/application/conversation-messages.js';
import { CANCELLED_CALL } from '../../src/harness/domain/turn-message.js';
import { TENANT, must, readFileTool, settled, stepFrames, world, type World } from './support.js';

const agent: AgentDefinition = { kind: 'agent', name: 'agent', model: 'primary', tools: [readFileTool()] };
const user = (text: string, id?: string) => ({ ...(id ? { id } : {}), role: 'user' as const, parts: [{ type: 'text' as const, text }] });
const texts = (messages: UIMessage[]) =>
  messages.map((message) =>
    message.parts
      .filter((part) => part.type !== 'step-start')
      .map((part) => (part.type === 'text' ? part.text : `[${part.type}]`))
      .join(''),
  );

/** A run waiting on a tool call, the way a run is busy for as long as a test needs. */
async function waitingOnTool(w: World) {
  const { run } = await w.runs.start({ tenantId: TENANT, definition: agent, input: 'read a' });
  const waiting = await settled(w, run.id);
  expect(waiting.status).toBe('waiting');
  const [call] = await w.interrupts.openUnderRoot(TENANT, run.id);
  return { run: waiting, conversationId: must(waiting.conversationId), call: must(call) };
}

const readA = { toolCalls: [{ toolCallId: 'c1', toolName: 'read_file', input: { path: 'a' } }] };

describe('a queued message', () => {
  test('waits for the run going, then starts the next run with it', async () => {
    const w = world([readA, { text: 'a says hi' }, { text: 'and b is empty' }]);
    const { run, conversationId, call } = await waitingOnTool(w);

    const sent = await w.messages.send({ tenantId: TENANT, conversationId, message: user('now read b') });
    expect(sent.runId).toBe(run.id);
    expect((await w.store.getRun(run.id))?.queuedSeq).toBe(sent.message.seq);

    await w.interrupts.resolve(TENANT, call.id, { outcome: 'success', output: 'hi' }, 'test');
    expect((await settled(w, run.id)).status).toBe('completed');
    // The turn after the tool did not see it: it was for after.
    expect(texts(must(w.model.requests[1]).messages)).not.toContain('now read b');

    const next = must(await w.store.getRun(inboxRunId(conversationId, sent.message.seq)), 'the follow-up');
    expect((await settled(w, next.id)).status).toBe('completed');
    expect(next.definition).toEqual(run.definition);
    expect(texts(must(w.model.requests[2]).messages).at(-1)).toBe('now read b');
    expect(await w.messages.pending(conversationId)).toEqual([]);
    expect((await stepFrames(w, next.id)).map((frame) => frame.key)).toEqual(['turn:1:deliver', 'turn:1']);
  });

  test('stays queued after a run that failed, and the next start takes it', async () => {
    const w = world([readA, { fail: { status: 400, message: 'bad request' } }, { text: 'got both' }]);
    const { run, conversationId, call } = await waitingOnTool(w);
    await w.messages.send({ tenantId: TENANT, conversationId, message: user('queued one') });
    await w.interrupts.resolve(TENANT, call.id, { outcome: 'success', output: 'hi' }, 'test');
    expect((await settled(w, run.id)).status).toBe('failed');
    expect(await w.messages.pending(conversationId)).toHaveLength(1);

    const { run: next } = await w.runs.start({ tenantId: TENANT, definition: agent, conversationId, input: 'started by hand' });
    expect((await settled(w, next.id)).status).toBe('completed');
    expect(texts(must(w.model.requests[2]).messages).slice(-2)).toEqual(['started by hand', 'queued one']);
    expect(await w.messages.pending(conversationId)).toEqual([]);
  });

  test('sent twice under one key is one message', async () => {
    const w = world([readA]);
    const { conversationId } = await waitingOnTool(w);
    const first = await w.messages.send({ tenantId: TENANT, conversationId, message: user('once', 'msg_1') });
    const again = await w.messages.send({ tenantId: TENANT, conversationId, message: user('once', 'msg_1') });
    expect(again.created).toBe(false);
    expect(again.message.id).toBe(first.message.id);
    expect(await w.messages.pending(conversationId)).toHaveLength(1);
  });

  test('can be taken back until it is delivered', async () => {
    const w = world([readA, { text: 'ok' }]);
    const { run, conversationId, call } = await waitingOnTool(w);
    const sent = await w.messages.send({ tenantId: TENANT, conversationId, message: user('never mind') });
    await w.messages.unsend(conversationId, sent.message.id);
    expect(await w.messages.pending(conversationId)).toEqual([]);

    await w.interrupts.resolve(TENANT, call.id, { outcome: 'success', output: 'hi' }, 'test');
    expect((await settled(w, run.id)).status).toBe('completed');
    // Nothing waits, so nothing follows.
    expect(await w.store.getRun(inboxRunId(conversationId, sent.message.seq))).toBeNull();
  });
});

describe('with nothing going', () => {
  test('a message starts a run of the agent that ran last', async () => {
    const w = world([{ text: 'first' }, { text: 'second' }]);
    const { run } = await w.runs.start({ tenantId: TENANT, definition: agent, input: 'one' });
    const conversationId = must((await settled(w, run.id)).conversationId);

    const sent = await w.messages.send({ tenantId: TENANT, conversationId, message: user('two'), mode: 'steer' });
    expect(sent.runId).toBe(inboxRunId(conversationId, sent.message.seq));
    const next = await settled(w, must(sent.runId));
    expect(next.status).toBe('completed');
    expect(next.definition).toEqual(run.definition);
    expect(texts(await w.transcript.messages(conversationId))).toEqual(['one', 'first ', 'two', 'second ']);
  });

  test('a conversation nothing has run on needs the definition', async () => {
    const w = world([{ text: 'hello' }]);
    const { id: conversationId } = await w.transcript.createConversation({ tenantId: TENANT });
    await expect(w.messages.send({ tenantId: TENANT, conversationId, message: user('hi') })).rejects.toThrow(/definition/);
    const sent = await w.messages.send({ tenantId: TENANT, conversationId, message: user('hi'), definition: agent });
    expect((await settled(w, must(sent.runId))).status).toBe('completed');
  });
});

describe('a steered message', () => {
  test('is read at the run\'s next turn, after the tool results', async () => {
    const w = world([readA, { text: 'a says hi, and noted' }]);
    const { run, conversationId, call } = await waitingOnTool(w);

    const sent = await w.messages.send({ tenantId: TENANT, conversationId, message: user('also mention b'), mode: 'steer' });
    expect(sent.runId).toBe(run.id);
    // Still waiting on the tool: a turn is taken once its calls are all answered.
    expect((await settled(w, run.id)).status).toBe('waiting');

    await w.interrupts.resolve(TENANT, call.id, { outcome: 'success', output: 'hi' }, 'test');
    const done = await settled(w, run.id);
    expect(done.status).toBe('completed');
    expect(texts(must(w.model.requests[1]).messages)).toEqual(['read a', '[tool-read_file]', 'also mention b']);
    expect((await stepFrames(w, run.id)).map((frame) => frame.key)).toEqual(['turn:1', 'turn:1:dispatch', 'turn:2:deliver', 'turn:2']);
    // Read by this run: nothing follows it.
    expect(await w.store.getRun(inboxRunId(conversationId, sent.message.seq))).toBeNull();
  });

  test('sent during the last turn keeps the run going for another', async () => {
    let finish!: () => void;
    const held = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const w = world([{ text: 'all done', holdUntil: held }, { text: 'and the extra bit' }]);
    const { run } = await w.runs.start({ tenantId: TENANT, definition: agent, input: 'go' });
    while (w.model.requests.length === 0) await Bun.sleep(1);
    const conversationId = must((await w.store.getRun(run.id))?.conversationId);

    await w.messages.send({ tenantId: TENANT, conversationId, message: user('one more thing'), mode: 'steer' });
    finish();
    const done = await settled(w, run.id);
    expect(done.status).toBe('completed');
    expect(done.turnsCompleted).toBe(2);
    expect(texts(must(w.model.requests[1]).messages).at(-1)).toBe('one more thing');
  });

  test('leaves queued messages for after', async () => {
    const w = world([readA, { text: 'turn two' }, { text: 'the queued one' }]);
    const { run, conversationId, call } = await waitingOnTool(w);
    await w.messages.send({ tenantId: TENANT, conversationId, message: user('later'), mode: 'queue' });
    await w.messages.send({ tenantId: TENANT, conversationId, message: user('now-ish'), mode: 'steer' });

    await w.interrupts.resolve(TENANT, call.id, { outcome: 'success', output: 'hi' }, 'test');
    expect((await settled(w, run.id)).status).toBe('completed');
    expect(texts(must(w.model.requests[1]).messages).slice(-1)).toEqual(['now-ish']);
    const [follow] = (await w.store.listRunsForConversation(conversationId)).filter((other) => other.id !== run.id);
    expect((await settled(w, must(follow).id)).status).toBe('completed');
    expect(texts(must(w.model.requests[2]).messages).slice(-1)).toEqual(['later']);
  });
});

describe('a message sent now', () => {
  test('cancels the run going and starts the next with it, queued ones first', async () => {
    const w = world([readA, { text: 'on it' }]);
    const { run, conversationId } = await waitingOnTool(w);
    await w.messages.send({ tenantId: TENANT, conversationId, message: user('queued before') });
    const sent = await w.messages.send({ tenantId: TENANT, conversationId, message: user('stop, do this'), mode: 'now' });
    expect(sent.runId).toBe(inboxRunId(conversationId, sent.message.seq));

    expect((await settled(w, run.id)).status).toBe('cancelled');
    const next = await settled(w, must(sent.runId));
    expect(next.status).toBe('completed');

    // The cancelled turn's call is answered, and the follow-up read both messages, the one sent now last.
    const prompt = must(w.model.requests[1]).messages;
    expect(texts(prompt)).toEqual(['read a', '[tool-read_file]', 'queued before', 'stop, do this']);
    const part = prompt[1]?.parts.find(isToolUIPart) as { state: string; errorText: string };
    expect(part).toMatchObject({ state: 'output-error', errorText: CANCELLED_CALL });
  });

  test('with nothing going is a plain start', async () => {
    const w = world([{ text: 'one' }, { text: 'two' }]);
    const { run } = await w.runs.start({ tenantId: TENANT, definition: agent, input: 'hi' });
    const conversationId = must((await settled(w, run.id)).conversationId);
    const sent = await w.messages.send({ tenantId: TENANT, conversationId, message: user('again'), mode: 'now' });
    expect((await settled(w, must(sent.runId))).status).toBe('completed');
  });

  test('a plain cancel starts nothing, and what was queued stays', async () => {
    const w = world([readA]);
    const { run, conversationId } = await waitingOnTool(w);
    await w.messages.send({ tenantId: TENANT, conversationId, message: user('queued') });
    await w.runs.cancel(TENANT, run.id, 'stop');
    expect((await settled(w, run.id)).status).toBe('cancelled');
    expect((await w.store.listRunsForConversation(conversationId)).map((other) => other.id)).toEqual([run.id]);
    expect(await w.messages.pending(conversationId)).toHaveLength(1);
  });
});

describe('runs on one conversation', () => {
  const plugins = { cache: { kind: 'cache' as const, scopeFrom: ['userId'] }, failover: { kind: 'fallback' as const, models: ['fallback'] } };
  const names = (run: { definition: unknown }) => ((run.definition as AgentDefinition).resolvedPlugins ?? []).map((plugin) => plugin.name);

  test('a run a message starts keeps the metadata its caller set, and a cache scope reads it', async () => {
    const w = world([{ text: 'first' }, { text: 'second' }, { text: 'third' }], { plugins });
    const { run } = await w.runs.start({ tenantId: TENANT, definition: agent, input: 'one', metadata: { userId: '42' } });
    const conversationId = must((await settled(w, run.id)).conversationId);

    const two = await settled(w, must((await w.messages.send({ tenantId: TENANT, conversationId, message: user('two') })).runId));
    const sent = await w.messages.send({ tenantId: TENANT, conversationId, message: user('three'), definition: { ...agent, plugins: ['cache'] } });
    const three = await settled(w, must(sent.runId));

    expect(two.metadata).toEqual({ userId: '42', fromInbox: true, after: run.id });
    expect(three.metadata).toEqual({ userId: '42', fromInbox: true, after: two.id });
    expect((three.definition as AgentDefinition).resolvedPlugins).toEqual([{ name: 'cache', kind: 'cache', scopeFrom: ['userId'], scope: { userId: '42' } }]);
  });

  test('plugins a message sets are kept for the runs messages start, until one sets them back to null', async () => {
    const w = world([readA, { text: 'a says hi' }, { text: 'two' }, { text: 'three' }, { text: 'four' }], { plugins });
    const { run, conversationId, call } = await waitingOnTool(w);

    const queued = await w.messages.send({ tenantId: TENANT, conversationId, message: user('two'), plugins: ['failover'] });
    await w.interrupts.resolve(TENANT, call.id, { outcome: 'success', output: 'hi' }, 'test');
    // The run going keeps its own.
    expect(names(await settled(w, run.id))).toEqual([]);

    const two = await settled(w, must(await w.store.getRun(inboxRunId(conversationId, queued.message.seq))).id);
    expect(names(two)).toEqual(['failover']);
    // The definition's own list is left alone, for `null` to go back to.
    expect((two.definition as AgentDefinition).plugins).toBeUndefined();

    const three = await settled(w, must((await w.messages.send({ tenantId: TENANT, conversationId, message: user('three') })).runId));
    expect(names(three)).toEqual(['failover']);

    const four = await settled(w, must((await w.messages.send({ tenantId: TENANT, conversationId, message: user('four'), plugins: null })).runId));
    expect(names(four)).toEqual([]);
  });

  test('a plugin the deployment does not define is refused before the message is taken', async () => {
    const w = world([{ text: 'first' }], { plugins });
    const { run } = await w.runs.start({ tenantId: TENANT, definition: agent, input: 'one' });
    const conversationId = must((await settled(w, run.id)).conversationId);
    await expect(w.messages.send({ tenantId: TENANT, conversationId, message: user('two'), plugins: ['nope'] })).rejects.toThrow(/no plugin "nope"/);
    expect(await w.store.listRunsForConversation(conversationId)).toHaveLength(1);
    expect(await w.messages.pending(conversationId)).toEqual([]);
  });
});

import { describe, expect, test } from 'bun:test';
import type { VercelChatBody } from '@junction/shared/v1';
import { readUIMessageStream, type UIMessage, type UIMessageChunk } from 'ai';
import type { Response } from 'express';
import { RunChunkReader } from '../../src/harness/application/run-chunk.reader.js';
import { agentUiStream, parseCursor, replayedUiStream, type UiEvent } from '../../src/harness/interface/agent-ui-stream.js';
import { RunEventReader } from '../../src/harness/interface/run-event.reader.js';
import { VercelController } from '../../src/harness/interface/vercel.controller.js';
import { TENANT, must, readFileTool, settled, world, type World } from './support.js';

const agent = { kind: 'agent' as const, name: 'agent', model: 'primary', tools: [readFileTool()], compaction: 'off' as const };

/** The chunks folded into the message the AI SDK would show. */
async function fold(chunks: UIMessageChunk[]): Promise<UIMessage> {
  const stream = new ReadableStream<UIMessageChunk>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
  let last: UIMessage | undefined;
  for await (const message of readUIMessageStream({ stream })) last = message;
  return must(last, 'a message');
}

const textOf = (message: UIMessage) =>
  message.parts
    .filter((part) => part.type === 'text')
    .map((part) => (part as { text: string }).text)
    .join('|');

/** Reads until `stop` says so, or the stream ends. Stopping returns the generator, which stops its follower. */
async function read(stream: AsyncGenerator<UiEvent>, stop: (event: UiEvent) => boolean = () => false): Promise<UiEvent[]> {
  const events: UiEvent[] = [];
  for await (const event of stream) {
    events.push(event);
    if (stop(event)) break;
  }
  return events;
}

/** Reads until `stop` says so, leaving the stream open to be read on. */
async function readSome(stream: AsyncGenerator<UiEvent>, stop: (event: UiEvent) => boolean): Promise<UiEvent[]> {
  const events: UiEvent[] = [];
  for (;;) {
    const next = await stream.next();
    if (next.done) return events;
    events.push(next.value);
    if (stop(next.value)) return events;
  }
}

const saysWord = (word: string) => (event: UiEvent) => event.chunk.type === 'text-delta' && event.chunk.delta.includes(word);

/** The run's message as a reconnecting client is sent it. */
async function reconnect(w: World, runId: string, cursor: string | null = null) {
  const reader = new RunEventReader(w.store, w.turns, w.signals);
  const stored = must(await reader.replay(runId, parseCursor(cursor)), 'the run');
  return replayedUiStream(runId, stored.turns, stored.interrupts, parseCursor(cursor), (resume) => reader.follow(runId, { resume }), { until: 'end' });
}

/** Lets the run's advance start in the background, and waits until the model's words are in the log. */
async function midTurn(w: World, runId: string, word: string): Promise<void> {
  void w.scheduler.tick();
  const reader = new RunEventReader(w.store, w.turns, w.signals);
  for (let i = 0; i < 400; i += 1) {
    const turns = (await reader.replay(runId))?.turns ?? [];
    if (turns.some((turn) => turn.chunks.some(({ chunk }) => chunk.type === 'text-delta' && chunk.delta.includes(word)))) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`the model never said ${word}`);
}

describe('reattaching to an agent run', () => {
  test('a reconnect rebuilds the whole message, does not run answered calls again, and follows the turn in progress', async () => {
    const w = world([
      { text: 'Let me look.', toolCalls: [{ toolCallId: 'c1', toolName: 'read_file', input: { path: 'a.ts' } }] },
      { text: 'It exports one constant', holdUntilAborted: true },
      { text: 'It exports one constant.' },
    ]);
    const { run } = await w.runs.start({ tenantId: TENANT, definition: agent, input: 'What is in a.ts?' });
    await settled(w, run.id);
    const call = must((await w.interrupts.openUnderRoot(TENANT, run.id)).find((interrupt) => interrupt.kind === 'tool_call'));
    await w.interrupts.resolve(TENANT, call.id, { outcome: 'success', output: 'export const a = 1' }, 'test');
    await midTurn(w, run.id, 'constant');

    const stream = await reconnect(w, run.id);
    const replayed = await readSome(stream, saysWord('constant'));
    // The call was answered before the reconnect: replayed as already run, so useChat does not run it again.
    expect(replayed.find((event) => event.chunk.type === 'tool-input-available')?.chunk).toMatchObject({ toolCallId: 'c1', providerExecuted: true });

    // A pod goes away mid-turn: the same stream carries on into the retry.
    w.harness.handOver('test');
    const following = read(stream);
    await settled(w, run.id);
    const all = [...replayed, ...(await following)];
    expect(all.at(-1)?.chunk).toMatchObject({ type: 'finish', finishReason: 'stop' });
    const live = await fold(all.map((event) => event.chunk));
    expect(live.parts.some((part) => part.type === 'data-junction-retry')).toBe(true);
    expect(textOf(live)).toBe('Let me look. |It exports one constant |It exports one constant. ');

    // Rebuilt afterwards, only the attempt that counted is there.
    const rebuilt = await fold((await read(await reconnect(w, run.id))).map((event) => event.chunk));
    expect(textOf(rebuilt)).toBe('Let me look. |It exports one constant. ');
    expect(rebuilt.parts.some((part) => part.type === 'data-junction-retry')).toBe(false);
    expect(rebuilt.parts.find((part) => part.type === 'tool-read_file')).toMatchObject({ state: 'output-available', output: 'export const a = 1' });
  });

  test('a client that kept what it had resumes after its Last-Event-ID, and ends up with every chunk once', async () => {
    const w = world([
      { text: 'Let me look at it.', toolCalls: [{ toolCallId: 'c1', toolName: 'read_file', input: { path: 'a.ts' } }] },
      { text: 'It exports one constant.' },
    ]);
    const { run } = await w.runs.start({ tenantId: TENANT, definition: agent, input: 'What is in a.ts?' });
    await settled(w, run.id);
    const call = must((await w.interrupts.openUnderRoot(TENANT, run.id)).find((interrupt) => interrupt.kind === 'tool_call'));
    await w.interrupts.resolve(TENANT, call.id, { outcome: 'success', output: 'export const a = 1' }, 'test');
    await settled(w, run.id);

    const whole = await read(await reconnect(w, run.id));
    const expected = await fold(whole.map((event) => event.chunk));

    // Cut anywhere: mid-text, on the tool's answer, between turns.
    for (const cut of [whole.findIndex(saysWord('look')), whole.findIndex((event) => event.id.endsWith(':out:c1')), whole.findIndex(saysWord('one'))]) {
      expect(cut).toBeGreaterThan(0);
      const kept = whole.slice(0, cut + 1);
      const resumed = (await read(await reconnect(w, run.id, whole[cut]?.id ?? null))).filter((event) => event.chunk.type !== 'start');
      const message = await fold([...kept, ...resumed].map((event) => event.chunk));
      expect(textOf(message)).toBe(textOf(expected));
      expect(message.parts.find((part) => part.type === 'tool-read_file')).toMatchObject({ state: 'output-available' });
      // Nothing the client had is sent again, bar the answer, which is idempotent.
      const repeated = resumed.filter((event) => kept.some((had) => had.id === event.id) && !event.id.includes(':out:'));
      expect(repeated).toEqual([]);
    }
  });

  test('a reconnect with a Last-Event-ID reads only the log the client is owed', async () => {
    const w = world([
      { text: 'Let me look at it.', toolCalls: [{ toolCallId: 'c1', toolName: 'read_file', input: { path: 'a.ts' } }] },
      { text: 'It exports one constant.' },
    ]);
    const { run } = await w.runs.start({ tenantId: TENANT, definition: agent, input: 'What is in a.ts?' });
    await settled(w, run.id);
    const call = must((await w.interrupts.openUnderRoot(TENANT, run.id)).find((interrupt) => interrupt.kind === 'tool_call'));
    await w.interrupts.resolve(TENANT, call.id, { outcome: 'success', output: 'export const a = 1' }, 'test');
    await settled(w, run.id);
    const whole = await read(await reconnect(w, run.id));

    const reads: [string, number][] = [];
    const read$ = w.streamLog.read.bind(w.streamLog);
    w.streamLog.read = (attemptId, afterSeq) => {
      reads.push([attemptId, afterSeq]);
      return read$(attemptId, afterSeq);
    };
    const cut = whole.findIndex(saysWord('one'));
    const cursor = must(whole[cut]).id;
    const stream = await reconnect(w, run.id, cursor);
    const replayReads = [...reads];
    const resumed = await read(stream);

    // The first turn is not read at all, the second only after the cursor.
    // (Following on afterwards looks past each turn's last seq, finding nothing.)
    const [, attemptId, at] = cursor.split(':');
    expect(replayReads).toEqual([[must(attemptId), Number(at)]]);
    // And the answer to the first turn's call is still known for what it is.
    expect(resumed.some((event) => event.id.endsWith(':out:c1'))).toBe(false);
    expect(resumed.at(-1)?.chunk).toMatchObject({ type: 'finish' });
  });

  test('reconnecting with an id from an attempt since replaced marks it retried and sends the new attempt in a step of its own', async () => {
    const w = world([{ text: 'a partial answer', holdUntilAborted: true }, { text: 'the whole answer' }]);
    const { run } = await w.runs.start({ tenantId: TENANT, definition: agent, input: 'go' });
    await midTurn(w, run.id, 'answer');
    const had = await read(await reconnect(w, run.id), saysWord('answer'));

    w.harness.handOver('test');
    await settled(w, run.id);
    const resumed = (await read(await reconnect(w, run.id, had.at(-1)?.id ?? null))).filter((event) => event.chunk.type !== 'start');
    expect(resumed.map((event) => event.chunk.type).slice(0, 3)).toEqual(['data-junction-retry', 'finish-step', 'start-step']);

    const message = await fold([...had, ...resumed].map((event) => event.chunk));
    expect(textOf(message)).toBe('a partial answer |the whole answer ');
    const retry = message.parts.find((part) => part.type === 'data-junction-retry') as { data: { abandonedAttemptId: string } } | undefined;
    expect(retry?.data.abandonedAttemptId).toBe(had.at(-1)?.id.split(':')[1]);
  });

  test('the live POST stream marks a turn retried mid-stream instead of merging the two attempts', async () => {
    const w = world([{ text: 'a partial answer', holdUntilAborted: true }, { text: 'the whole answer' }]);
    const { run } = await w.runs.start({ tenantId: TENANT, definition: agent, input: 'go' });
    const reader = new RunEventReader(w.store, w.turns, w.signals);
    const stream = agentUiStream(reader.follow(run.id), run.id, { until: 'end' });
    void w.scheduler.tick();
    const before = await readSome(stream, saysWord('answer'));
    w.harness.handOver('test');
    const after = read(stream);
    await settled(w, run.id);
    const message = await fold([...before, ...(await after)].map((event) => event.chunk));
    expect(textOf(message)).toBe('a partial answer |the whole answer ');
    expect(message.parts.filter((part) => part.type === 'step-start')).toHaveLength(2);
  });
});

describe('a finished run whose stream log retention has dropped', () => {
  test('reattaching rebuilds the same message from what the turns left behind', async () => {
    const w = world([
      { text: 'Let me look at it.', toolCalls: [{ toolCallId: 'c1', toolName: 'read_file', input: { path: 'a.ts' } }] },
      { text: 'It exports one constant.' },
    ]);
    const { run } = await w.runs.start({ tenantId: TENANT, definition: agent, input: 'What is in a.ts?' });
    await settled(w, run.id);
    const call = must((await w.interrupts.openUnderRoot(TENANT, run.id)).find((interrupt) => interrupt.kind === 'tool_call'));
    await w.interrupts.resolve(TENANT, call.id, { outcome: 'success', output: 'export const a = 1' }, 'test');
    await settled(w, run.id);
    const before = await fold((await read(await reconnect(w, run.id))).map((event) => event.chunk));
    const streamedBefore = await turnTexts(w, run.id);

    w.clock.advance(2 * 24 * 60 * 60_000);
    expect((await w.sweeper.sweep()).streamLogPruned).toBe(2);
    expect(w.streamLog.chunks.size).toBe(0);

    const after = await fold((await read(await reconnect(w, run.id))).map((event) => event.chunk));
    expect(textOf(after)).toBe(textOf(before));
    expect(after.parts.find((part) => part.type === 'tool-read_file')).toMatchObject({ state: 'output-available', toolCallId: 'c1', output: 'export const a = 1' });
    // And `/stream`, turn by turn.
    expect(await turnTexts(w, run.id)).toEqual(streamedBefore);
  });
});

/** Each turn's words as `/v1/runs/{id}/stream` sends them. */
async function turnTexts(w: World, runId: string): Promise<string[]> {
  const texts: string[] = [];
  for await (const { chunk } of new RunChunkReader(w.store, w.turns, w.signals).follow(runId)) {
    if (chunk.type === 'start') texts.push('');
    if (chunk.type === 'text-delta') texts[texts.length - 1] += chunk.delta;
  }
  return texts;
}

describe('the run stream across a retried turn', () => {
  test('a reader resuming from a replaced attempt carries on with its frame, not the first turn', async () => {
    const w = world([
      { text: 'first turn', toolCalls: [{ toolCallId: 'c1', toolName: 'read_file', input: { path: 'a' } }] },
      { text: 'partial second', holdUntilAborted: true },
      { text: 'final second' },
    ]);
    const { run } = await w.runs.start({ tenantId: TENANT, definition: agent, input: 'go' });
    await settled(w, run.id);
    const call = must((await w.interrupts.openUnderRoot(TENANT, run.id)).find((interrupt) => interrupt.kind === 'tool_call'));
    await w.interrupts.resolve(TENANT, call.id, { outcome: 'success', output: 'x' }, 'test');
    await midTurn(w, run.id, 'second');

    const reader = new RunChunkReader(w.store, w.turns, w.signals);
    let last: string | null = null;
    for await (const event of reader.follow(run.id)) {
      last = event.id;
      if (event.chunk.type === 'text-delta' && event.chunk.delta.includes('second')) break;
    }

    w.harness.handOver('test');
    await settled(w, run.id);
    const resumed = [];
    for await (const event of reader.follow(run.id, { after: last })) resumed.push(event.chunk);
    expect(resumed[0]).toMatchObject({ type: 'data-junction-retry' });
    const words = resumed.filter((chunk) => chunk.type === 'text-delta').map((chunk) => (chunk as { delta: string }).delta);
    expect(words.join('')).toBe('final second ');
  });
});

describe('GET /v1/vercel/chat/{chatId}/stream', () => {
  /** A response that records what it is sent, and can be closed from the client's side. */
  function response() {
    const written: string[] = [];
    const closers: (() => void)[] = [];
    const res = {
      statusCode: 200,
      destroyed: false,
      writableEnded: false,
      on: (event: string, handler: () => void) => {
        if (event === 'close') closers.push(handler);
        return res;
      },
      status: (code: number) => {
        res.statusCode = code;
        return res;
      },
      setHeader: () => res,
      flushHeaders: () => undefined,
      write: (text: string) => written.push(text),
      end: () => {
        res.writableEnded = true;
      },
    };
    const chunks = () =>
      written
        .flatMap((block) => block.split('\n'))
        .filter((line) => line.startsWith('data: ') && line !== 'data: [DONE]')
        .map((line) => JSON.parse(line.slice(6)) as UIMessageChunk);
    return {
      res,
      chunks,
      close: () => {
        for (const close of closers) close();
      },
    };
  }

  const controllerFor = (w: World) =>
    new VercelController(w.chats, w.runs, new RunEventReader(w.store, w.turns, w.signals));
  const tenant = { tenantId: { value: TENANT } } as never;

  test('is 204 for a chat with nothing going, and for a run waiting on the caller', async () => {
    const w = world([{ toolCalls: [{ toolCallId: 'c1', toolName: 'read_file', input: { path: 'a' } }] }]);
    const controller = controllerFor(w);
    const none = response();
    await controller.reconnect(tenant, 'chat-unknown', none.res as unknown as Response);
    expect(none.res.statusCode).toBe(204);

    const posted = response();
    const body: VercelChatBody = { id: 'chat-1', agent: { name: 'chat', model: 'primary', tools: [readFileTool()], compaction: 'off' }, messages: [{ id: 'u1', role: 'user', parts: [{ type: 'text', text: 'go' }] }] };
    await Promise.all([controller.chat(tenant, body, posted.res as unknown as Response), w.scheduler.settle()]);
    expect(posted.chunks().at(-1)).toMatchObject({ type: 'finish', finishReason: 'tool-calls' });

    const parked = response();
    await controller.reconnect(tenant, 'chat-1', parked.res as unknown as Response);
    expect(parked.res.statusCode).toBe(204);
  });

  test('streams the run a chat is in the middle of, by the chat id useChat knows it by', async () => {
    const w = world([{ text: 'still thinking about it', holdUntilAborted: true }, { text: 'done' }]);
    const controller = controllerFor(w);
    const body: VercelChatBody = { id: 'chat-2', agent: { name: 'chat', model: 'primary', compaction: 'off' }, messages: [{ id: 'u1', role: 'user', parts: [{ type: 'text', text: 'go' }] }] };
    const posted = response();
    const posting = controller.chat(tenant, body, posted.res as unknown as Response);
    let runId = '';
    for (let i = 0; i < 200 && !runId; i += 1) {
      runId = (await w.store.listRuns(TENANT, { limit: 1 }))[0]?.id ?? '';
      if (!runId) await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await midTurn(w, runId, 'about');
    posted.close();
    await posting;

    const resumed = response();
    const reconnecting = controller.reconnect(tenant, 'chat-2', resumed.res as unknown as Response);
    for (let i = 0; i < 200 && !resumed.chunks().some((chunk) => chunk.type === 'text-delta' && chunk.delta.includes('about')); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(resumed.res.statusCode).toBe(200);
    expect(resumed.chunks()[0]).toMatchObject({ type: 'start', messageId: `msg_${runId.slice(4)}` });
    w.harness.handOver('test');
    await Promise.all([reconnecting, w.scheduler.settle()]);
    expect(textOf(await fold(resumed.chunks()))).toBe('still thinking about it |done ');
  });
});

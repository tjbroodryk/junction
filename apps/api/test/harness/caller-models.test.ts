import { describe, expect, test } from 'bun:test';
import { answerModelCall } from '@junction/sdk';
import type { ModelCallPayload } from '@junction/shared/v1';
import { interruptToWire } from '../../src/harness/interface/wire.js';
import { supportedInfo } from '../../src/models/domain/deployments.js';
import { supportedModel } from '../../src/models/domain/supported-models.js';
import { syntheticPack } from '../../src/providers/synthetic.pack.js';
import type { LlmStepOutput } from '../../src/harness/domain/llm.js';
import type { Interrupt } from '../../src/harness/domain/interrupt.js';
import { TENANT, must, readFileTool, settled, stepFrames, tickTo, world, type World } from './support.js';

/** A world whose `mine` model is the caller's to call. */
function callerWorld(): World {
  const w = world();
  w.catalog.add({ id: 'mine', provider: 'caller', externalModelId: 'claude-test' });
  return w;
}

/** The run's open model call, once the turn has asked for it. */
async function modelCall(w: World, runId: string, not: string[] = []): Promise<Interrupt> {
  for (let tries = 0; tries < 400; tries += 1) {
    const open = (await w.interrupts.openUnderRoot(TENANT, runId)).find((interrupt) => interrupt.kind === 'model_call' && !not.includes(interrupt.id));
    if (open) {
      return open;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('no model_call opened');
}

function textChunks(text: string): Record<string, unknown>[] {
  return [
    { type: 'start' },
    { type: 'start-step' },
    { type: 'text-start', id: 't' },
    { type: 'text-delta', id: 't', delta: text },
    { type: 'text-end', id: 't' },
    { type: 'finish-step' },
    { type: 'finish' },
  ];
}

const USAGE = { inputTokens: 7, outputTokens: 3 };

describe('a model the caller calls', () => {
  test('the turn opens a model_call with the prompt, and the answer the caller streams back is the turn', async () => {
    const w = callerWorld();
    const { run } = await w.runs.start({
      tenantId: TENANT,
      definition: { kind: 'agent', name: 'agent', model: 'mine', system: 'Be brief.' },
      input: { prompt: 'hi' },
    });
    const settling = settled(w, run.id);

    const call = await modelCall(w, run.id);
    const payload = call.payload as unknown as ModelCallPayload;
    expect(payload.modelId).toBe('mine');
    expect(payload.externalModelId).toBe('claude-test');
    expect(payload.request?.system).toBe('Be brief.');
    expect(payload.request?.messages.map((message) => message.role)).toEqual(['user']);

    expect(await w.modelCalls.append(TENANT, call.id, { chunks: textChunks('hello there') })).toEqual({ applied: true, lastSeq: 7 });
    const { applied } = await w.interrupts.resolve(TENANT, call.id, { outcome: 'success', finishReason: 'stop', usage: USAGE, providerModelId: 'claude-test-0101' }, 'test');
    expect(applied).toBe(true);

    const done = await settling;
    expect(done.status).toBe('completed');
    expect((done.output as { text: string }).text).toBe('hello there');

    const [turn] = await stepFrames(w, run.id);
    const output = must(turn).output as LlmStepOutput;
    expect(output.usage.inputTokens).toBe(7);
    expect(output.usage.outputTokens).toBe(3);
    // Readers follow the turn's own attempt, which holds what the caller sent.
    expect((await w.streamLog.read(output.attemptId, 0))?.map((entry): string => entry.chunk.type)).toEqual(textChunks('').map((chunk) => String(chunk.type)));

    const messages = await w.transcript.messages(done.conversationId as string);
    expect(messages.map((message) => message.role)).toEqual(['user', 'assistant']);
    // Answered, the call no longer carries the transcript.
    expect(must(await w.store.getInterrupt(call.id)).payload.request).toBeNull();
    // Nothing went to a provider.
    expect(w.model.requests).toHaveLength(0);
  });

  test('a tool the model asks for is handed out as usual, and the next call carries its result', async () => {
    const w = callerWorld();
    const { run } = await w.runs.start({
      tenantId: TENANT,
      definition: { kind: 'agent', name: 'agent', model: 'mine', tools: [readFileTool()] },
      input: { prompt: 'read a.ts' },
    });
    const first = settled(w, run.id);
    const asked = await modelCall(w, run.id);
    expect((asked.payload as unknown as ModelCallPayload).request?.tools.map((tool) => tool.name)).toEqual(['read_file']);
    await w.modelCalls.append(TENANT, asked.id, {
      chunks: [
        { type: 'start' },
        { type: 'start-step' },
        { type: 'tool-input-available', toolCallId: 'c1', toolName: 'read_file', input: { path: 'a.ts' }, dynamic: true },
        { type: 'finish-step' },
        { type: 'finish' },
      ],
    });
    await w.interrupts.resolve(TENANT, asked.id, { outcome: 'success', finishReason: 'tool-calls', usage: USAGE }, 'test');

    expect((await first).status).toBe('waiting');
    const [toolCall] = await w.interrupts.openUnderRoot(TENANT, run.id);
    expect(toolCall?.kind).toBe('tool_call');
    await w.interrupts.resolve(TENANT, must(toolCall).id, { outcome: 'success', output: { content: 'hi' } }, 'test');

    const second = settled(w, run.id);
    const again = await modelCall(w, run.id, [asked.id]);
    const sent = JSON.stringify((again.payload as unknown as ModelCallPayload).request?.messages);
    expect(sent).toContain('"content":"hi"');
    await w.modelCalls.append(TENANT, again.id, { chunks: textChunks('it says hi') });
    await w.interrupts.resolve(TENANT, again.id, { outcome: 'success', finishReason: 'stop', usage: USAGE }, 'test');

    const done = await second;
    expect(done.status).toBe('completed');
    expect(done.turnsCompleted).toBe(2);
  });

  test('an error the caller calls retryable is asked again on a new call; one it does not fails the run', async () => {
    const w = callerWorld();
    const { run } = await w.runs.start({ tenantId: TENANT, definition: { kind: 'agent', name: 'agent', model: 'mine' }, input: { prompt: 'hi' } });
    const first = settled(w, run.id);
    const failed = await modelCall(w, run.id);
    await w.interrupts.resolve(TENANT, failed.id, { outcome: 'error', errorText: 'overloaded', retryable: true }, 'test');
    expect((await first).status).toBe('waiting');

    const second = tickTo(w, run.id);
    const again = await modelCall(w, run.id, [failed.id]);
    expect(again.key).toBe('model_call:turn:1:2');
    await w.interrupts.resolve(TENANT, again.id, { outcome: 'error', errorText: 'the key was refused' }, 'test');

    const done = await second;
    expect(done.status).toBe('failed');
    expect(done.error?.message).toContain('the key was refused');
  });

  test('a batch sent twice lands once, a gap is refused, and a late batch is told so', async () => {
    const w = callerWorld();
    const { run } = await w.runs.start({ tenantId: TENANT, definition: { kind: 'agent', name: 'agent', model: 'mine' }, input: { prompt: 'hi' } });
    const settling = settled(w, run.id);
    const call = await modelCall(w, run.id);
    const chunks = textChunks('once');

    await w.modelCalls.append(TENANT, call.id, { chunks: chunks.slice(0, 4), seq: 1 });
    expect(await w.modelCalls.append(TENANT, call.id, { chunks: chunks.slice(0, 4), seq: 1 })).toEqual({ applied: true, lastSeq: 4 });
    await expect(w.modelCalls.append(TENANT, call.id, { chunks: chunks.slice(6), seq: 7 })).rejects.toThrow('gap');
    await w.modelCalls.append(TENANT, call.id, { chunks: chunks.slice(3), seq: 4 });
    await w.interrupts.resolve(TENANT, call.id, { outcome: 'success', finishReason: 'stop', usage: USAGE }, 'test');

    const done = await settling;
    expect((done.output as { text: string }).text).toBe('once');
    expect(await w.modelCalls.append(TENANT, call.id, { chunks: [{ type: 'finish' }] })).toEqual({ applied: false, lastSeq: 7 });
  });

  test('the SDK answers a call with the caller\'s own model: chunks as they stream, then the finish', async () => {
    const w = callerWorld();
    const { run } = await w.runs.start({ tenantId: TENANT, definition: { kind: 'agent', name: 'agent', model: 'mine' }, input: { prompt: 'hi' } });
    const settling = settled(w, run.id);
    const call = await modelCall(w, run.id);

    const mine = syntheticPack.create({ provider: 'synthetic', apiKey: '', source: 'tenant' }, supportedInfo(must(supportedModel('synthetic-fast'))));
    const posted: number[] = [];
    await answerModelCall(
      interruptToWire(call),
      mine,
      {
        chunks: async (id, body) => {
          posted.push(body.chunks.length);
          return w.modelCalls.append(TENANT, id, body);
        },
        resolve: async (id, resolution, resolvedBy) => {
          const { interrupt, applied } = await w.interrupts.resolve(TENANT, id, resolution, resolvedBy ?? null);
          return { interrupt: interruptToWire(interrupt), applied };
        },
      },
      new AbortController().signal,
    );

    const done = await settling;
    expect(done.status).toBe('completed');
    expect((done.output as { text: string }).text.length).toBeGreaterThan(0);
    // Streamed over more than one post, not sent whole at the end.
    expect(posted.length).toBeGreaterThan(1);
    const [turn] = await stepFrames(w, run.id);
    expect((must(turn).output as LlmStepOutput).usage.outputTokens).toBeGreaterThan(0);
  });

  test('a resolution that is not a ModelCallResolution is refused and the call stays open', async () => {
    const w = callerWorld();
    const { run } = await w.runs.start({ tenantId: TENANT, definition: { kind: 'agent', name: 'agent', model: 'mine' }, input: { prompt: 'hi' } });
    const settling = settled(w, run.id);
    const call = await modelCall(w, run.id);

    await expect(w.interrupts.resolve(TENANT, call.id, { outcome: 'success', finishReason: 'stop' }, 'test')).rejects.toThrow('usage');
    expect(must(await w.store.getInterrupt(call.id)).status).toBe('open');

    await w.runs.cancel(TENANT, run.id, 'test');
    expect((await settling).status).toBe('cancelled');
    // The attempt closed its own call on the way out.
    expect(must(await w.store.getInterrupt(call.id)).status).not.toBe('open');
  });
});

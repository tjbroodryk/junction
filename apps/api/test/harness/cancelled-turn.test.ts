import { describe, expect, test } from 'bun:test';
import type { UIMessage } from '@junction/shared/v1';
import { isToolUIPart } from 'ai';
import { CANCELLED_CALL, settleUnanswered, turnMessageId } from '../../src/harness/domain/turn-message.js';
import { agentUiStream } from '../../src/harness/interface/agent-ui-stream.js';
import { RunEventReader } from '../../src/harness/interface/run-event.reader.js';
import { TENANT, must, readFileTool, settled, stepFrames, world, type World } from './support.js';

type ToolPart = { type: string; toolCallId: string; state: string; errorText?: string };
const toolParts = (message: UIMessage) => message.parts.filter(isToolUIPart) as unknown as ToolPart[];

async function startedStreaming(w: World) {
  while (w.model.requests.length === 0) await Bun.sleep(1);
  // The stream has reached its hold once the text is in.
  await Bun.sleep(5);
}

async function lastTurnMessage(w: World, runId: string, conversationId: string) {
  const [frame] = (await stepFrames(w, runId)).filter((candidate) => candidate.kind === 'agent.llm').slice(-1);
  return must(await w.transcript.message(conversationId, turnMessageId(must(frame).id, must(frame).attempt)), 'the turn message');
}

describe('a cancelled turn', () => {
  test('keeps what it streamed as cancelled, and the next run on the conversation reads it', async () => {
    const w = world([{ text: 'a long answer', holdUntilAborted: true }, { text: 'picking up' }]);
    const { run } = await w.runs.start({ tenantId: TENANT, definition: { kind: 'agent', name: 'agent', model: 'primary' }, input: 'go' });
    await startedStreaming(w);

    await w.runs.cancel(TENANT, run.id, 'stop');
    const done = await settled(w, run.id);
    expect(done.status).toBe('cancelled');
    const conversationId = must(done.conversationId);

    const stored = await lastTurnMessage(w, run.id, conversationId);
    expect(stored.status).toBe('cancelled');
    expect(stored.message.metadata).toMatchObject({ cancelled: true });
    expect(stored.message.parts.find((part) => part.type === 'text')).toMatchObject({ text: 'a long answer ' });

    const next = await w.runs.start({ tenantId: TENANT, definition: { kind: 'agent', name: 'agent', model: 'primary' }, conversationId, input: 'go on' });
    expect((await settled(w, next.run.id)).status).toBe('completed');
    const prompt = must(w.model.requests[1]).messages;
    expect(prompt.map((message) => message.role)).toEqual(['user', 'assistant', 'user']);
    expect(prompt[1]?.id).toBe(stored.message.id);
  });

  test('drops a call the model was still writing', async () => {
    const w = world([{ text: 'reading', toolCalls: [{ toolCallId: 'c1', toolName: 'read_file', input: { path: 'a' } }], holdInLastToolCall: true }]);
    const { run } = await w.runs.start({ tenantId: TENANT, definition: { kind: 'agent', name: 'agent', model: 'primary', tools: [readFileTool()] }, input: 'go' });
    await startedStreaming(w);

    await w.runs.cancel(TENANT, run.id, 'stop');
    const done = await settled(w, run.id);
    const stored = await lastTurnMessage(w, run.id, must(done.conversationId));
    expect(stored.status).toBe('cancelled');
    expect(toolParts(stored.message)).toEqual([]);
  });

  test('answers a call that was out when the run was cancelled', async () => {
    const w = world([{ toolCalls: [{ toolCallId: 'c1', toolName: 'read_file', input: { path: 'a' } }] }, { text: 'fine' }]);
    const { run } = await w.runs.start({ tenantId: TENANT, definition: { kind: 'agent', name: 'agent', model: 'primary', tools: [readFileTool()] }, input: 'go' });
    expect((await settled(w, run.id)).status).toBe('waiting');

    await w.runs.cancel(TENANT, run.id, 'stop');
    const done = await settled(w, run.id);
    const conversationId = must(done.conversationId);
    const stored = await lastTurnMessage(w, run.id, conversationId);
    expect(stored.status).toBe('ready');
    expect(toolParts(stored.message)).toEqual([expect.objectContaining({ toolCallId: 'c1', state: 'output-error', errorText: CANCELLED_CALL })]);

    // The next prompt has a result for the call.
    const next = await w.runs.start({ tenantId: TENANT, definition: { kind: 'agent', name: 'agent', model: 'primary', tools: [readFileTool()] }, conversationId, input: 'again' });
    expect((await settled(w, next.run.id)).status).toBe('completed');
    expect(toolParts(must(must(w.model.requests[1]).messages[1]))).toEqual([expect.objectContaining({ state: 'output-error' })]);
  });

  test('a stream ends with abort, not an error', async () => {
    const w = world([{ text: 'a long answer', holdUntilAborted: true }]);
    const { run } = await w.runs.start({ tenantId: TENANT, definition: { kind: 'agent', name: 'agent', model: 'primary' }, input: 'go' });
    await startedStreaming(w);
    await w.runs.cancel(TENANT, run.id, 'stop');
    await settled(w, run.id);

    const reader = new RunEventReader(w.store, w.turns, w.signals);
    const chunks: string[] = [];
    for await (const event of agentUiStream(reader.follow(run.id), run.id, { until: 'end' })) chunks.push(event.chunk.type);
    expect(chunks.slice(-2)).toEqual(['abort', 'finish']);
    expect(chunks).not.toContain('error');
  });
});

describe('settleUnanswered', () => {
  const message = (parts: unknown[]): UIMessage => ({ id: 'm', role: 'assistant', parts }) as UIMessage;

  test('leaves answered calls and text alone, and says when there was nothing to do', () => {
    expect(settleUnanswered(message([{ type: 'text', text: 'hi' }, { type: 'tool-x', toolCallId: 'a', state: 'output-available', input: {}, output: 1 }]), 'no')).toBeNull();
  });

  test('closes calls never answered, including ones waiting on an approval', () => {
    const settled = must(
      settleUnanswered(
        message([
          { type: 'tool-x', toolCallId: 'a', state: 'input-available', input: {} },
          { type: 'dynamic-tool', toolName: 'y', toolCallId: 'b', state: 'approval-requested', input: {}, approval: { id: 'p' } },
          { type: 'tool-x', toolCallId: 'c', state: 'input-streaming' },
        ]),
        'cancelled',
      ),
    );
    expect(settled.parts).toEqual([
      { type: 'tool-x', toolCallId: 'a', state: 'output-error', input: {}, errorText: 'cancelled' },
      { type: 'dynamic-tool', toolName: 'y', toolCallId: 'b', state: 'output-error', input: {}, approval: { id: 'p' }, errorText: 'cancelled' },
    ] as unknown as UIMessage['parts']);
  });
});

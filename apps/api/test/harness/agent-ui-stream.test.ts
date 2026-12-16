import { describe, expect, test } from 'bun:test';
import { readUIMessageStream, type UIMessage, type UIMessageChunk } from 'ai';
import { agentUiStream } from '../../src/harness/interface/agent-ui-stream.js';
import { RunEventReader } from '../../src/harness/interface/run-event.reader.js';
import { TENANT, readFileTool, settled, world } from './support.js';

/** The chunks as the AI SDK would read them, folded into the message it would show. */
async function asAiSdkMessage(chunks: UIMessageChunk[]): Promise<UIMessage> {
  const stream = new ReadableStream<UIMessageChunk>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
  let last: UIMessage | undefined;
  for await (const message of readUIMessageStream({ stream })) last = message;
  if (!last) throw new Error('the stream built no message');
  return last;
}

describe('an agent run as an AI SDK UI message stream', () => {
  test('every turn is a step of one message, and a tool call carries its answer', async () => {
    const w = world([
      { text: 'Let me look.', toolCalls: [{ toolCallId: 'c1', toolName: 'read_file', input: { path: 'a.ts' } }] },
      { text: 'It exports one constant.' },
    ]);
    const reader = new RunEventReader(w.store, w.turns, w.signals);
    const { run } = await w.runs.start({
      tenantId: TENANT,
      definition: { kind: 'agent', name: 'agent', model: 'primary', tools: [readFileTool()], compaction: 'off' },
      input: 'What is in a.ts?',
    });

    const chunks: UIMessageChunk[] = [];
    const following = (async () => {
      // Through to the end: the tool call is answered from here, the way the SDK's handlers answer.
      for await (const { chunk } of agentUiStream(reader.follow(run.id), run.id, { until: 'end' })) {
        chunks.push(chunk);
        if (chunk.type === 'tool-input-available') {
          const [call] = (await w.interrupts.openUnderRoot(TENANT, run.id)).filter((interrupt) => interrupt.kind === 'tool_call');
          await w.interrupts.resolve(TENANT, call!.id, { outcome: 'success', output: { content: 'export const a = 1' } }, 'test');
        }
      }
    })();
    await settled(w, run.id);
    await following;

    expect(chunks[0]).toMatchObject({ type: 'start' });
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', finishReason: 'stop' });
    expect(chunks.filter((chunk) => chunk.type === 'start-step')).toHaveLength(2);
    expect(chunks.filter((chunk) => chunk.type === 'start')).toHaveLength(1);

    const message = await asAiSdkMessage(chunks);
    expect(message.role).toBe('assistant');
    const tool = message.parts.find((part) => part.type === 'tool-read_file') as { state: string; output: unknown } | undefined;
    expect(tool).toMatchObject({ state: 'output-available', output: { content: 'export const a = 1' } });
    const text = message.parts.filter((part) => part.type === 'text').map((part) => (part as { text: string }).text).join('');
    expect(text).toContain('Let me look.');
    expect(text).toContain('It exports one constant.');
  });

  test('a run that fails ends with an error the AI SDK shows', async () => {
    const w = world([{ fail: { status: 401, message: 'bad key' } }]);
    const reader = new RunEventReader(w.store, w.turns, w.signals);
    const { run } = await w.runs.start({ tenantId: TENANT, definition: { kind: 'agent', name: 'agent', model: 'primary', compaction: 'off' }, input: 'hi' });
    await settled(w, run.id);

    const chunks: UIMessageChunk[] = [];
    for await (const { chunk } of agentUiStream(reader.follow(run.id), run.id)) chunks.push(chunk);
    expect(chunks.map((chunk) => chunk.type)).toEqual(['start', 'error', 'finish']);
  });
});

import { describe, expect, test } from 'bun:test';
import { readUIMessageStream, type UIMessage, type UIMessageChunk } from 'ai';
import { MemoryStreamLog } from '../../src/harness/infrastructure/memory/memory-stream-log.js';
import { AttemptChunks, chunksOf } from '../../src/harness/application/attempt-chunks.js';
import type { Frame } from '../../src/harness/domain/frame.js';
import type { LlmStepOutput } from '../../src/harness/domain/llm.js';
import type { Run } from '../../src/harness/domain/run.js';
import { MemoryTranscriptStore } from '../../src/harness/infrastructure/memory/memory-transcript-store.js';

async function fold(chunks: UIMessageChunk[]): Promise<UIMessage | undefined> {
  const stream = new ReadableStream<UIMessageChunk>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
  let last: UIMessage | undefined;
  for await (const message of readUIMessageStream({ stream })) last = message;
  return last;
}

const output = (extra: Partial<LlmStepOutput> = {}): LlmStepOutput => ({
  attemptId: 'step_1',
  messageId: 'msg_1',
  position: null,
  modelId: 'primary',
  finishReason: 'tool-calls',
  text: 'Let me look.',
  toolCalls: [{ toolCallId: 'c1', toolName: 'read_file', input: { path: 'a.ts' } }],
  usage: {} as never,
  cached: false,
  ...extra,
});

describe('a turn whose log has gone', () => {
  const run = { id: 'run_1', conversationId: null } as unknown as Run;

  test('is rebuilt from its output when the run has no conversation, and resumes by seq', async () => {
    const turns = new AttemptChunks(new MemoryStreamLog(), new MemoryTranscriptStore());
    const frame = { id: 'frm_1', status: 'completed', output: output() } as unknown as Frame;
    const all = await turns.read({ run, frame, attemptId: 'step_1' }, 0);

    const message = await fold(all.map((entry) => entry.chunk));
    expect(message?.parts).toEqual([
      { type: 'step-start' },
      { type: 'text', text: 'Let me look.', state: 'done' },
      expect.objectContaining({ type: 'dynamic-tool', toolName: 'read_file', toolCallId: 'c1', state: 'input-available', input: { path: 'a.ts' } }),
    ]);
    // Seqs are stable, so a cursor into a rebuilt turn means the same place twice.
    expect(await turns.read({ run, frame, attemptId: 'step_1' }, 2)).toEqual(all.slice(2));
    expect((await turns.lastSeqs([{ run, frame, attemptId: 'step_1' }])).get('step_1')).toBe(all.length);
  });

  test('is nothing at all while the turn is still going', async () => {
    const turns = new AttemptChunks(new MemoryStreamLog(), new MemoryTranscriptStore());
    const frame = { id: 'frm_1', status: 'running', output: null } as unknown as Frame;
    expect(await turns.read({ run, frame, attemptId: 'step_1' }, 0)).toEqual([]);
    expect(await turns.lastSeqs([{ run, frame, attemptId: 'step_1' }])).toEqual(new Map());
  });

  test('a stored message folds back to the same parts the model streamed', async () => {
    const message: UIMessage = {
      id: 'msg_1',
      role: 'assistant',
      parts: [
        { type: 'step-start' },
        { type: 'reasoning', text: 'Thinking it over.', state: 'done', providerMetadata: { anthropic: { signature: 'sig' } } },
        { type: 'text', text: 'Here it is.', state: 'done' },
        { type: 'source-url', sourceId: 's1', url: 'https://example.com', title: 'Example' },
        { type: 'data-note', id: 'n1', data: { kept: true } },
      ],
    };
    const rebuilt = await fold(chunksOf(message, 'stop'));
    expect(rebuilt?.id).toBe('msg_1');
    // The SDK adds its own bookkeeping as it folds (a reasoning id, unset metadata); what was there comes back.
    expect(rebuilt?.parts).toMatchObject(message.parts);
  });
});

import { isStaticToolUIPart, readUIMessageStream, type UIMessage, type UIMessageChunk } from 'ai';
import type { DirectToolDefinition } from '@junction/shared/v1';
import type { LoadgenClient } from './client.js';
import { Phase, type Recorder } from './metrics.js';

export interface RunInput {
  client: LoadgenClient;
  tenantId: string;
  recorder: Recorder;
  model: string;
  /** Model turns: a tool call on each but the last, which answers. */
  turns: number;
  toolLatencyMs: number;
  promptTokens: number;
}

export interface RunOutcome {
  conversationId: string | null;
  /** Responses read: the first post, and one per round of tool outputs. */
  requests: number;
  unterminatedStreams: number;
  outstandingAtEnd: number;
  /** The run ended without the model's answer. */
  unanswered: boolean;
}

const READ_FILE: DirectToolDefinition = {
  type: 'direct',
  name: 'read_file',
  description: 'Reads a file the caller has access to.',
  inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
};

/**
 * One virtual user: a whole agent run, driven the way `useChat` drives it.
 *
 * Post the user message to `/v1/vercel/chat`, parse the stream with the
 * **SDK's own** `readUIMessageStream`, and when it stops at tool calls, post
 * the assistant message back with their outputs filled in. The same run
 * carries on, under the same message, until the model answers. Using the
 * SDK's parser rather than our own is the point: it makes this an
 * independent check of the wire-compatibility claim rather than a check of
 * our writer against our reader.
 */
export async function runConversation(input: RunInput): Promise<RunOutcome> {
  const conversationStarted = performance.now();
  const chatId = crypto.randomUUID();
  const script = [
    ...Array.from({ length: Math.max(0, input.turns - 1) }, (_unused, index) => ({
      toolCalls: [{ toolName: 'read_file', input: { path: `file-${index}.ts` } }],
      finishReason: 'tool-calls',
    })),
    {},
  ];
  const agent = {
    name: 'loadgen-chat',
    model: input.model,
    tools: [READ_FILE],
    maxTurns: input.turns + 1,
    settings: { providerOptions: { synthetic: { turns: script } } },
  };

  const outcome: RunOutcome = { conversationId: null, requests: 0, unterminatedStreams: 0, outstandingAtEnd: 0, unanswered: false };
  const user: UIMessage = { id: `msg_${crypto.randomUUID()}`, role: 'user', parts: [{ type: 'text', text: filler(input.promptTokens) }] };
  let assistant: UIMessage | undefined;
  let answeredAt: number | null = null;

  for (;;) {
    const started = performance.now();
    const response = await input.client.chat({ id: chatId, agent, messages: assistant ? [user, assistant] : [user] });
    input.recorder.record(Phase.Ttfb, input.tenantId, performance.now() - started);
    if (answeredAt !== null) input.recorder.record(Phase.ToolTurnaround, input.tenantId, performance.now() - answeredAt);

    if (!response.ok || !response.body) {
      // A 429 on a tight tenant is the limiter doing its job. It is counted
      // rather than thrown so a load run keeps going and the report can assert
      // *which* tenants saw them.
      input.recorder.count(response.status === 429 ? 'throttled' : 'request_errors', input.tenantId);
      break;
    }
    outcome.conversationId ??= response.headers.get('x-junction-conversation-id');

    const seen = await consume(response.body, input, started, assistant);
    outcome.requests += 1;
    input.recorder.record(Phase.RequestTotal, input.tenantId, performance.now() - started);
    if (!seen.terminated) outcome.unterminatedStreams += 1;
    assistant = seen.message ?? assistant;

    const owed = toolParts(assistant).filter((part) => part.state === 'input-available');
    if (owed.length === 0) {
      outcome.unanswered = seen.finishReason !== 'stop';
      break;
    }

    // Simulated work, so `tool_turnaround` measures junction rather than the
    // harness's own idle loop.
    await sleep(input.toolLatencyMs);
    assistant = answered(assistant!);
    answeredAt = performance.now();
  }

  if (outcome.conversationId) {
    const conversation = await input.client.conversation(outcome.conversationId);
    outcome.outstandingAtEnd = conversation.outstandingToolCalls.length;
  }

  input.recorder.record(Phase.ConversationTotal, input.tenantId, performance.now() - conversationStarted);
  return outcome;
}

interface Consumed {
  message: UIMessage | undefined;
  finishReason: string | undefined;
  terminated: boolean;
}

/**
 * Reads one response through the SDK's own parser, onto the message it
 * continues. The tool calls owed are the parts in `input-available`, which is
 * the SDK's own way of saying "this call has input and no output".
 */
async function consume(body: ReadableStream<Uint8Array>, input: RunInput, startedAt: number, continuing: UIMessage | undefined): Promise<Consumed> {
  const known = new Set(toolParts(continuing).map((part) => part.toolCallId));
  let message: UIMessage | undefined;
  let finishReason: string | undefined;
  let terminated = false;
  let firstContentAt: number | null = null;
  let previousPartAt: number | null = null;

  const chunks = sseToChunks(body).pipeThrough(
    new TransformStream<UIMessageChunk, UIMessageChunk>({
      transform(chunk, controller) {
        if (chunk.type === 'finish') {
          terminated = true;
          finishReason = chunk.finishReason;
        }
        controller.enqueue(chunk);
      },
    }),
  );

  for await (const built of readUIMessageStream({ stream: chunks, ...(continuing ? { message: continuing } : {}) })) {
    const now = performance.now();
    message = built;
    for (const part of built.parts) {
      if (part.type === 'text' && firstContentAt === null && part.text.length > 0) {
        firstContentAt = now;
        input.recorder.record(Phase.Ttft, input.tenantId, now - startedAt);
      }
    }
    for (const part of toolParts(built)) {
      if (part.state === 'input-available' && !known.has(part.toolCallId)) {
        known.add(part.toolCallId);
        input.recorder.record(Phase.TimeToInterrupt, input.tenantId, now - startedAt);
      }
    }
    if (previousPartAt !== null) input.recorder.record(Phase.InterToken, input.tenantId, now - previousPartAt);
    previousPartAt = now;
  }

  return { message, finishReason, terminated };
}

function toolParts(message: UIMessage | undefined) {
  return (message?.parts ?? []).filter(isStaticToolUIPart);
}

/** The message as `addToolOutput` leaves it: every owed call given an output. */
function answered(message: UIMessage): UIMessage {
  return {
    ...message,
    parts: message.parts.map((part) =>
      isStaticToolUIPart(part) && part.state === 'input-available' ? ({ ...part, state: 'output-available', output: { ok: true } } as unknown as typeof part) : part,
    ),
  };
}

/**
 * SSE bytes → `UIMessageChunk`s.
 *
 * Twenty lines rather than a dependency, and deliberately minimal: it reads
 * `data:` lines and ignores event names, which is exactly what the SDK's own
 * `DefaultChatTransport` does. A harness that parsed *more* than a real client
 * would be able to see a stream a real client could not.
 */
function sseToChunks(body: ReadableStream<Uint8Array>): ReadableStream<UIMessageChunk> {
  const decoder = new TextDecoder();
  let buffer = '';

  return body.pipeThrough(
    new TransformStream<Uint8Array, UIMessageChunk>({
      transform(bytes, controller) {
        buffer += decoder.decode(bytes, { stream: true });

        for (;;) {
          const boundary = buffer.indexOf('\n\n');
          if (boundary === -1) break;

          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);

          for (const line of frame.split('\n')) {
            if (!line.startsWith('data:')) continue;
            const payload = line.slice(5).trim();
            if (payload.length === 0 || payload === '[DONE]') continue;
            try {
              controller.enqueue(JSON.parse(payload) as UIMessageChunk);
            } catch {
              // A frame we could not parse is a failure worth seeing in the
              // report rather than one that kills the run.
            }
          }
        }
      },
    }),
  );
}

/** Roughly `tokens` tokens of prose, so a prompt has a realistic size. */
function filler(tokens: number): string {
  const sentence = 'Summarise the change and say whether it is safe to ship. ';
  return sentence.repeat(Math.max(1, Math.ceil((tokens * 4) / sentence.length)));
}

function sleep(ms: number): Promise<void> {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

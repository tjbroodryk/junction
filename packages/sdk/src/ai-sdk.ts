import type { JunctionChatOptions, VercelChatBody, UIMessage as WireMessage } from '@junction/shared/v1';
import {
  createUIMessageStreamResponse,
  jsonSchema,
  pipeUIMessageStreamToResponse,
  tool,
  type Agent,
  type ModelMessage,
  type OutputInterface,
  type ToolSet,
  type UIMessage,
  type UIMessageChunk,
} from 'ai';

/** Status and headers for a UI message stream response, as the AI SDK takes them. */
type UIMessageStreamResponseInit = Omit<Parameters<typeof createUIMessageStreamResponse>[0], 'stream'>;

/** The AI SDK's runtime context type, which it does not export; read off the `Agent` contract. */
type RuntimeContext = Agent<JunctionChatOptions, ToolSet> extends Agent<JunctionChatOptions, ToolSet, infer C, never> ? C : never;

/** The AI SDK `Agent` a junction agent is, with its structured output typed as `O`. */
type AgentContract<O> = Agent<JunctionChatOptions, ToolSet, RuntimeContext, OutputInterface<O, O>>;

/**
 * What `stream` resolves to: the AI SDK's `StreamTextResult` (`textStream`,
 * `fullStream`, `toUIMessageStreamResponse`, `output`, …) plus the run and
 * conversation it is streaming. Token usage reads undefined: junction meters it.
 */
export type JunctionStreamResult<O = string> = Awaited<ReturnType<AgentContract<O>['stream']>> & {
  runId: string;
  conversationId: string;
};

/** What `generate` resolves to: the AI SDK's `GenerateTextResult` plus the run and conversation. */
export type JunctionGenerateResult<O = string> = Awaited<ReturnType<AgentContract<O>['generate']>> & {
  runId: string;
  conversationId: string;
};
import type { AgentSpec } from './agent.js';
import type { TenantClient } from './client.js';
import { handlersOf, type ToolSpec } from './tools.js';

/** What an AI SDK caller hands `generate` and `stream`, plus junction's own. */
export interface JunctionAgentCall {
  prompt?: string | ModelMessage[];
  messages?: ModelMessage[];
  /** UI messages as `useChat` sends them; used as they are, with no conversion. */
  uiMessages?: UIMessage[];
  /** Continue this conversation. */
  conversationId?: string;
  /** The AI SDK chat id: names a conversation, made the first time it is seen. */
  chatId?: string;
  abortSignal?: AbortSignal;
  /**
   * Junction's per-run options: resource keys, an approval policy,
   * compaction, cache, metadata. Where the AI SDK puts call options, so
   * `createAgentUIStreamResponse({ agent, uiMessages, options })` passes them.
   */
  options?: JunctionChatOptions;
}

const NO_USAGE = {
  inputTokens: undefined,
  inputTokenDetails: { noCacheTokens: undefined, cacheReadTokens: undefined, cacheWriteTokens: undefined },
  outputTokens: undefined,
  outputTokenDetails: { textTokens: undefined, reasoningTokens: undefined },
  totalTokens: undefined,
};

/**
 * A junction agent behind the AI SDK's `Agent` interface (`agent-v1`), so it
 * goes wherever an AI SDK agent goes: `createAgentUIStreamResponse`, a route
 * returning `stream(...).toUIMessageStreamResponse()`, `generate` for text.
 *
 * Junction runs the whole loop (durable, metered, compacted, cached, with
 * sub-agents as child runs); the tool handlers given to the SDK run here, as
 * the calls arrive. What comes back is the AI SDK's own shape, built from
 * `POST /v1/vercel/chat`, junction's stream of the run as one UI message.
 *
 * Token usage is not reported per call: junction meters it, and the AI SDK
 * fields read undefined.
 */
export class JunctionAgent<O = string> implements AgentContract<O> {
  readonly version = 'agent-v1' as const;
  readonly id: string | undefined;
  /** The agent's tools as the AI SDK knows them: schemas only, since junction decides when they run. */
  readonly tools: ToolSet;

  constructor(
    private readonly client: TenantClient,
    readonly spec: AgentSpec<O>,
    options: { id?: string } = {},
  ) {
    this.id = options.id;
    this.tools = Object.fromEntries(
      spec.tools.map((entry) => [
        entry.definition.name,
        tool({ description: entry.definition.description, inputSchema: jsonSchema((entry.definition as { inputSchema?: object }).inputSchema ?? { type: 'object' }) }),
      ]),
    );
  }

  /** Every direct tool, sub-agents' included, has a handler here, and there is no approval to wait for. */
  private get resolvesEverything(): boolean {
    const handled = handlersOf(this.spec.tools);
    const direct = (specs: readonly ToolSpec<unknown, unknown>[]): string[] =>
      specs.flatMap((spec) => [...(spec.definition.type === 'direct' ? [spec.definition.name] : []), ...direct(spec.tools ?? [])]);
    return direct(this.spec.tools).every((name) => handled.has(name)) && this.spec.definition.approval?.mode !== 'manual';
  }

  async generate(call: JunctionAgentCall): Promise<JunctionGenerateResult<O>> {
    const streamed = await this.open(call);
    const text = await streamed.text;
    // The AI SDK's result type is wider than what junction can say; the
    // fields it does not fill read undefined.
    return { ...streamed, text, output: await streamed.output, finishReason: await streamed.finishReason } as unknown as JunctionGenerateResult<O>;
  }

  async stream(call: JunctionAgentCall): Promise<JunctionStreamResult<O>> {
    return this.open(call);
  }

  private async open(call: JunctionAgentCall): Promise<JunctionStreamResult<O>> {
    const body: VercelChatBody = {
      // Streamed to the end when this process resolves every call; otherwise
      // stopped where a call is someone else's, as a browser's tools are.
      until: this.resolvesEverything ? 'end' : 'waiting',
      ...call.options,
      agent: (({ kind: _kind, ...agent }) => agent)(this.spec.definition),
      messages: (call.uiMessages ?? toUiMessages(call)) as unknown as WireMessage[],
      ...(call.conversationId ? { conversationId: call.conversationId } : {}),
      ...(call.chatId ? { id: call.chatId } : {}),
    };
    const { runId, conversationId, chunks } = await this.client.vercelChat(body, call.abortSignal);
    const replay = new Replay(chunks);
    // The handlers resolve while the stream is read; a run with none still finishes.
    const resolving = this.client.runs.follow(runId, { tools: this.spec.tools, signal: call.abortSignal });

    const text = (async () => {
      let out = '';
      for await (const chunk of replay.read()) if (chunk.type === 'text-delta') out += chunk.delta;
      return out;
    })();
    const finished = resolving.then((run) => run);
    return {
      runId,
      conversationId,
      text,
      textStream: readable(textOf(replay)),
      fullStream: readable(partsOf(replay)),
      stream: readable(partsOf(replay)),
      output: finished.then((run) => answerOf(run.output) as O),
      finishReason: finished.then((run) => (run.status === 'completed' ? 'stop' : 'error')),
      usage: Promise.resolve(NO_USAGE),
      totalUsage: Promise.resolve(NO_USAGE),
      steps: Promise.resolve([]),
      response: Promise.resolve({ id: runId, timestamp: new Date(), modelId: this.spec.definition.model, messages: [] }),
      consumeStream: async () => {
        for await (const _ of replay.read()) {
          // drain
        }
      },
      toUIMessageStream: () => replay.stream(),
      toUIMessageStreamResponse: (init: UIMessageStreamResponseInit = {}) =>
        createUIMessageStreamResponse({
          ...init,
          stream: replay.stream(),
          headers: { ...headersOf(init.headers), 'x-junction-run-id': runId, 'x-junction-conversation-id': conversationId },
        }),
      pipeUIMessageStreamToResponse: (response: Parameters<typeof pipeUIMessageStreamToResponse>[0]['response'], init: UIMessageStreamResponseInit = {}) =>
        pipeUIMessageStreamToResponse({ ...init, response, stream: replay.stream() }),
      // The AI SDK's result type is wider than what junction can say; the
      // fields not set here read undefined.
    } as unknown as JunctionStreamResult<O>;
  }
}

/** One stream, read as many times as asked: each reader starts from the first chunk. */
class Replay<T> {
  private readonly items: T[] = [];
  private done = false;
  private failure: unknown = null;
  private waiting: (() => void)[] = [];

  constructor(source: AsyncIterable<T>) {
    void (async () => {
      try {
        for await (const item of source) {
          this.items.push(item);
          this.wake();
        }
      } catch (error) {
        this.failure = error;
      } finally {
        this.done = true;
        this.wake();
      }
    })();
  }

  async *read(): AsyncGenerator<T> {
    for (let index = 0; ; index += 1) {
      while (index >= this.items.length) {
        if (this.failure) throw this.failure;
        if (this.done) return;
        await new Promise<void>((resolve) => this.waiting.push(resolve));
      }
      yield this.items[index] as T;
    }
  }

  stream(): ReadableStream<T> {
    const reader = this.read();
    return new ReadableStream<T>({
      async pull(controller) {
        const next = await reader.next();
        if (next.done) controller.close();
        else controller.enqueue(next.value);
      },
    });
  }

  private wake(): void {
    const waiting = this.waiting;
    this.waiting = [];
    for (const resolve of waiting) resolve();
  }
}

/** A generator as the AI SDK's streams are: a `ReadableStream` that can also be iterated with `for await`. */
function readable<T>(source: AsyncGenerator<T>): ReadableStream<T> & AsyncIterable<T> {
  const stream = new ReadableStream<T>({
    async pull(controller) {
      const next = await source.next();
      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
    async cancel() {
      await source.return(undefined);
    },
  });
  return Object.assign(stream, {
    async *[Symbol.asyncIterator]() {
      const reader = stream.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return;
          yield value;
        }
      } finally {
        reader.releaseLock();
      }
    },
  });
}

async function* textOf(replay: Replay<UIMessageChunk>): AsyncGenerator<string> {
  for await (const chunk of replay.read()) if (chunk.type === 'text-delta') yield chunk.delta;
}

/**
 * The UI chunks as the AI SDK's own stream parts (what `streamText` puts on
 * `fullStream`), which is what `createAgentUIStream` reads off an agent.
 */
async function* partsOf(replay: Replay<UIMessageChunk>): AsyncGenerator<Record<string, unknown>> {
  const calls = new Map<string, { toolName: string; input: unknown }>();
  for await (const chunk of replay.read()) {
    switch (chunk.type) {
      case 'start':
        yield { type: 'start' };
        break;
      case 'start-step':
        yield { type: 'start-step', request: {}, warnings: [] };
        break;
      case 'text-start':
      case 'text-end':
      case 'reasoning-start':
      case 'reasoning-end':
        yield { type: chunk.type, id: chunk.id };
        break;
      case 'text-delta':
      case 'reasoning-delta':
        yield { type: chunk.type, id: chunk.id, text: chunk.delta };
        break;
      case 'tool-input-available':
        calls.set(chunk.toolCallId, { toolName: chunk.toolName, input: chunk.input });
        yield { type: 'tool-call', toolCallId: chunk.toolCallId, toolName: chunk.toolName, input: chunk.input };
        break;
      case 'tool-output-available':
        yield { type: 'tool-result', toolCallId: chunk.toolCallId, ...calls.get(chunk.toolCallId), output: chunk.output };
        break;
      case 'tool-output-error':
        yield { type: 'tool-error', toolCallId: chunk.toolCallId, ...calls.get(chunk.toolCallId), error: chunk.errorText };
        break;
      case 'tool-output-denied':
        yield { type: 'tool-output-denied', toolCallId: chunk.toolCallId, toolName: calls.get(chunk.toolCallId)?.toolName };
        break;
      case 'tool-approval-request':
        yield { type: 'tool-approval-request', approvalId: chunk.approvalId, toolCall: { toolCallId: chunk.toolCallId, ...calls.get(chunk.toolCallId) } };
        break;
      case 'finish-step':
        yield { type: 'finish-step', response: { id: '', timestamp: new Date(), modelId: '' }, usage: NO_USAGE, performance: {}, finishReason: 'stop', rawFinishReason: undefined, providerMetadata: undefined };
        break;
      case 'finish':
        yield { type: 'finish', finishReason: chunk.finishReason ?? 'stop', rawFinishReason: undefined, totalUsage: NO_USAGE };
        break;
      case 'error':
        yield { type: 'error', error: chunk.errorText };
        break;
      default:
        break;
    }
  }
}

/**
 * AI SDK model messages as UI messages, for junction's transcript. Ids are a
 * digest of position and content, so a caller resending a growing history
 * resends the same ids and nothing is added twice.
 */
export function toUiMessages(call: Pick<JunctionAgentCall, 'prompt' | 'messages'>): UIMessage[] {
  if (typeof call.prompt === 'string') return [{ id: idFor(0, call.prompt), role: 'user', parts: [{ type: 'text', text: call.prompt }] }];
  const messages = call.messages ?? (Array.isArray(call.prompt) ? call.prompt : []);
  const out: UIMessage[] = [];
  const toolParts = new Map<string, Record<string, unknown>>();
  messages.forEach((message, index) => {
    const id = idFor(index, message);
    switch (message.role) {
      case 'system':
        out.push({ id, role: 'system', parts: [{ type: 'text', text: message.content }] });
        break;
      case 'user': {
        const content = typeof message.content === 'string' ? [{ type: 'text' as const, text: message.content }] : message.content;
        out.push({ id, role: 'user', parts: content.flatMap((part) => uiPartOf(part)) as UIMessage['parts'] });
        break;
      }
      case 'assistant': {
        const content = typeof message.content === 'string' ? [{ type: 'text' as const, text: message.content }] : message.content;
        const parts = content.flatMap((part): Record<string, unknown>[] => {
          if (part.type === 'text') return [{ type: 'text', text: part.text }];
          if (part.type === 'reasoning') return [{ type: 'reasoning', text: part.text }];
          if (part.type === 'tool-call') {
            const toolPart = { type: `tool-${part.toolName}`, toolCallId: part.toolCallId, state: 'input-available', input: part.input };
            toolParts.set(part.toolCallId, toolPart);
            return [toolPart];
          }
          return [];
        });
        out.push({ id, role: 'assistant', parts: parts as UIMessage['parts'] });
        break;
      }
      case 'tool':
        for (const part of message.content) {
          if (part.type !== 'tool-result') continue;
          const toolPart = toolParts.get(part.toolCallId);
          if (!toolPart) continue;
          const output = part.output as { type: string; value?: unknown };
          if (output.type === 'error-text' || output.type === 'error-json') {
            Object.assign(toolPart, { state: 'output-error', errorText: typeof output.value === 'string' ? output.value : JSON.stringify(output.value) });
          } else {
            Object.assign(toolPart, { state: 'output-available', output: output.value });
          }
        }
        break;
    }
  });
  return out;
}

function uiPartOf(part: unknown): Record<string, unknown>[] {
  const typed = part as { type: string; text?: string; image?: unknown; data?: unknown; mediaType?: string; filename?: string };
  if (typed.type === 'text') return [{ type: 'text', text: typed.text }];
  if (typed.type === 'image' || typed.type === 'file') {
    const source = typed.type === 'image' ? typed.image : typed.data;
    const url = source instanceof URL ? source.toString() : typeof source === 'string' ? source : null;
    if (!url) return [];
    return [{ type: 'file', mediaType: typed.mediaType ?? (typed.type === 'image' ? 'image/*' : 'application/octet-stream'), url, ...(typed.filename ? { filename: typed.filename } : {}) }];
  }
  return [];
}

/** A stable id for a message at a position. FNV-1a twice over, so it runs anywhere, edge runtimes included. */
function idFor(index: number, content: unknown): string {
  const text = `${index}:${JSON.stringify(content)}`;
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ code, 0x811c9dc5) >>> 0;
  }
  return `msg_ai_${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

function answerOf(output: unknown): unknown {
  if (output && typeof output === 'object' && !Array.isArray(output)) {
    const record = output as { structured?: unknown; text?: unknown };
    if ('structured' in record) return record.structured;
    if (typeof record.text === 'string') return record.text;
  }
  return output;
}

function headersOf(headers: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (headers) {
    new Headers(headers).forEach((value, key) => {
      out[key] = value;
    });
  }
  return out;
}

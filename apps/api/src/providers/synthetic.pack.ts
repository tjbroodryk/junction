import type {
  LanguageModelV4,
  LanguageModelV4CallOptions,
  LanguageModelV4FinishReason,
  LanguageModelV4StreamPart,
} from '@ai-sdk/provider';
import type { ProviderPack } from './provider-pack.js';

/**
 * The finish reason as a plain string.
 *
 * The SDK's own type is `{ unified, raw }` — a normalised reason plus whatever
 * the provider actually said. A script only ever names the unified half, and
 * `finished()` puts the pair back together, so a scenario file stays readable.
 */
type UnifiedFinishReason = LanguageModelV4FinishReason['unified'];

function finished(unified: UnifiedFinishReason): LanguageModelV4FinishReason {
  // `raw` mirrors `unified` rather than being left undefined: a synthetic run
  // should exercise the same "read the raw reason" paths a real provider does.
  return { unified, raw: unified };
}

/**
 * How a synthetic call is scripted.
 *
 * Supplied per request as `providerOptions.synthetic`, or baked into the model
 * row. Every field has a default, so `{}` is a valid script.
 */
export interface SyntheticScript {
  /** Same seed, same bytes, always. The property the whole thing rests on. */
  seed?: number;
  ttftMs?: number;
  tokensPerSecond?: number;
  outputTokens?: number;
  /**
   * Emit exactly this text instead of `outputTokens` of prose. How a scripted
   * model returns JSON for a structured-output step, or a known string a test
   * can assert on. Still streamed in chunks at `tokensPerSecond`.
   */
  text?: string;
  reasoningTokens?: number;
  toolCalls?: { toolName: string; input: unknown }[];
  finishReason?: UnifiedFinishReason;
  /**
   * Failure injection, as a first-class input.
   *
   * This is how the retry/terminal table, the escalation path and the stalled
   * step sweeper get exercised *under load* rather than only in unit tests with
   * a fake model. `abort_mid_stream` in particular is the one that matters:
   * it is not a user cancellation, and getting that distinction wrong is how
   * a step's retry cheerfully re-opens a stream somebody asked to stop.
   */
  failWith?:
    | { status: 429; retryAfterMs?: number; times?: number }
    | { status: number; times?: number }
    | 'abort_mid_stream'
    | null;
  /**
   * A different script per turn of a conversation.
   *
   * Chosen by the number of assistant messages already in the prompt, so an
   * agent loop can be scripted as "call a tool, then answer" without the model
   * caller knowing which turn it is on. The last entry repeats, which is what
   * keeps a scripted loop from calling a tool forever. Each entry is merged
   * over the script it sits in.
   */
  turns?: Omit<SyntheticScript, 'turns'>[];
}

const WORDS = [
  'the', 'model', 'considers', 'each', 'token', 'carefully', 'before', 'emitting',
  'it', 'and', 'then', 'continues', 'with', 'another', 'clause', 'that', 'reads',
  'like', 'prose', 'rather', 'than', 'noise', 'which', 'matters', 'because', 'a',
  'load', 'test', 'reading', 'lorem', 'ipsum', 'proves', 'nothing', 'about',
  'realistic', 'chunk', 'sizes', 'or', 'about', 'how', 'a', 'client', 'renders',
];

/**
 * A deterministic 32-bit PRNG.
 *
 * mulberry32: three lines, no dependency, and — the only property that
 * matters here — the same seed produces the same sequence on every machine and
 * every run. `Math.random()` would make a load report unreproducible and a
 * "byte-identical streams" test impossible to write.
 */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * A `LanguageModelV4` that emits a scripted stream and never opens a socket.
 *
 * A first-class provider kind rather than a test double hidden in `test/`, and
 * that distinction is the entire point: it goes through the real harness, the
 * real stream writer, the real rate limiter and the real retries, so what it
 * measures is a property of junction rather than of a mock.
 *
 * Three things it buys, each load-bearing:
 *
 * - **Load testing is possible at all.** Real providers cost money,
 *   rate-limit us, and vary by the second; none of those let you measure *our*
 *   p99. This makes throughput a property of junction rather than of
 *   Anthropic's afternoon.
 * - **Failure injection is an input**, not a mock — see `failWith`.
 * - **It is a product feature.** A customer pointing staging at
 *   `synthetic-fast` gets a deterministic junction to build against without
 *   burning their quota. It ships enabled and is gated per tenant by the same
 *   model allowlist as everything else.
 */
class SyntheticModel implements LanguageModelV4 {
  readonly specificationVersion = 'v4' as const;
  readonly provider = 'synthetic';
  readonly supportedUrls = {};

  constructor(
    readonly modelId: string,
    private readonly defaults: SyntheticScript,
  ) {}

  async doGenerate(options: LanguageModelV4CallOptions) {
    // Assembled by draining our own stream, so the two paths cannot describe
    // different behaviour for the same script.
    const { stream } = await this.doStream(options);
    const parts: LanguageModelV4StreamPart[] = [];
    for await (const part of streamToIterable(stream)) parts.push(part);

    const text = parts
      .filter((p): p is Extract<LanguageModelV4StreamPart, { type: 'text-delta' }> =>
        p.type === 'text-delta',
      )
      .map((p) => p.delta)
      .join('');
    const finish = parts.find(
      (p): p is Extract<LanguageModelV4StreamPart, { type: 'finish' }> => p.type === 'finish',
    );

    return {
      content: text.length > 0 ? [{ type: 'text' as const, text }] : [],
      finishReason: finish?.finishReason ?? finished('stop'),
      usage: finish?.usage ?? emptyUsage(),
      warnings: [],
    };
  }

  async doStream(options: LanguageModelV4CallOptions) {
    const script = this.scriptFor(options);
    const random = mulberry32(script.seed ?? 42);

    const stream = new ReadableStream<LanguageModelV4StreamPart>({
      start: async (controller) => {
        try {
          controller.enqueue({ type: 'stream-start', warnings: [] });

          if (script.failWith && typeof script.failWith === 'object' && shouldFail(script)) {
            // Thrown rather than enqueued as an `error` part: a 429 or a 500 is
            // a failure of the *call*, and the classifier has to see it as one
            // so the retry/terminal table applies.
            await sleep(script.ttftMs ?? 0);
            throw syntheticHttpError(script.failWith);
          }

          await sleep(script.ttftMs ?? 250);

          const reasoningTokens = script.reasoningTokens ?? 0;
          if (reasoningTokens > 0) {
            controller.enqueue({ type: 'reasoning-start', id: 'r0' });
            for (const chunk of chunks(reasoningTokens, random)) {
              await sleep(gapMs(script));
              controller.enqueue({ type: 'reasoning-delta', id: 'r0', delta: chunk });
            }
            controller.enqueue({ type: 'reasoning-end', id: 'r0' });
          }

          const outputTokens = script.text !== undefined ? Math.ceil(script.text.length / 3.5) : script.outputTokens ?? 400;
          const emitted = script.text !== undefined ? literalChunks(script.text) : chunks(outputTokens, random);

          controller.enqueue({ type: 'text-start', id: 't0' });
          for (const [index, chunk] of emitted.entries()) {
            if (script.failWith === 'abort_mid_stream' && index === Math.floor(emitted.length / 2)) {
              // An abort that is *not* a cancellation. The distinction is the
              // one that carries the most weight in `classify-error.ts`: both
              // surface as an AbortError, and treating this one as a user
              // cancellation would make a dropped socket silently terminal.
              throw abortMidStream();
            }
            await sleep(gapMs(script));
            controller.enqueue({ type: 'text-delta', id: 't0', delta: chunk });
          }
          controller.enqueue({ type: 'text-end', id: 't0' });

          const toolCalls = script.toolCalls ?? [];
          // Which turn of the conversation this is, so ids differ between
          // turns as a real provider's do.
          const turn = options.prompt.filter((message) => message.role === 'assistant').length;
          for (const [index, call] of toolCalls.entries()) {
            // Derived from the seed and the turn, so a replay of the same
            // script produces the same tool call ids — which is what lets the
            // conformance suite post results without recording them first.
            const toolCallId = `syn_${(script.seed ?? 42).toString(16)}_${turn}_${index}`;
            const input = JSON.stringify(call.input ?? {});
            controller.enqueue({
              type: 'tool-input-start',
              id: toolCallId,
              toolName: call.toolName,
            });
            controller.enqueue({ type: 'tool-input-delta', id: toolCallId, delta: input });
            controller.enqueue({ type: 'tool-input-end', id: toolCallId });
            controller.enqueue({
              type: 'tool-call',
              toolCallId,
              toolName: call.toolName,
              input,
            });
          }

          const inputTokens = estimateInputTokens(options);
          controller.enqueue({
            type: 'finish',
            finishReason: finished(
              script.finishReason ?? (toolCalls.length > 0 ? 'tool-calls' : 'stop'),
            ),
            usage: {
              inputTokens: {
                total: inputTokens,
                noCache: inputTokens,
                cacheRead: 0,
                cacheWrite: 0,
              },
              outputTokens: {
                total: outputTokens + reasoningTokens,
                text: outputTokens,
                reasoning: reasoningTokens,
              },
            },
          });
          controller.close();
        } catch (error) {
          controller.error(error);
        }
      },
    });

    return { stream };
  }

  /**
   * The script for this call: the request's own, over the model's defaults.
   *
   * Per-request wins, because the whole point of a scenario file is to drive
   * one install through many shapes without redeploying it.
   */
  private scriptFor(options: LanguageModelV4CallOptions): SyntheticScript {
    const supplied = options.providerOptions?.synthetic as SyntheticScript | undefined;
    const merged: SyntheticScript = { ...this.defaults, ...(supplied ?? {}) };
    if (!merged.turns || merged.turns.length === 0) return merged;

    const assistantTurns = options.prompt.filter((message) => message.role === 'assistant').length;
    const turn = merged.turns[Math.min(assistantTurns, merged.turns.length - 1)] ?? {};
    const { turns: _turns, ...base } = merged;
    // A turn that does not mention tool calls makes none, even if the model's
    // defaults do: "then answer" has to be expressible.
    return { ...base, toolCalls: [], finishReason: undefined, ...turn };
  }
}

function gapMs(script: SyntheticScript): number {
  const rate = script.tokensPerSecond ?? 60;
  // Per emitted chunk rather than per token, so a "60 tokens/second" script
  // really does take about a second for sixty tokens.
  return rate > 0 ? Math.max(0, Math.round(1000 / rate) * TOKENS_PER_CHUNK) : 0;
}

/** Words per emitted delta. Roughly what a real provider chunks at. */
const TOKENS_PER_CHUNK = 4;

function chunks(tokens: number, random: () => number): string[] {
  const out: string[] = [];
  for (let emitted = 0; emitted < tokens; emitted += TOKENS_PER_CHUNK) {
    const words: string[] = [];
    for (let index = 0; index < TOKENS_PER_CHUNK && emitted + index < tokens; index += 1) {
      words.push(WORDS[Math.floor(random() * WORDS.length)] as string);
    }
    out.push(`${words.join(' ')} `);
  }
  return out;
}

/**
 * Calls still owed a failure, per script, in this pod.
 *
 * A model instance is built per call and a retried attempt sends the same
 * prompt, so "fail the first attempt" cannot be read off the request. A
 * process-local count keyed by the script is the smallest thing that can
 * express it; `times` absent means every call fails, as before.
 */
const failuresOwed = new Map<string, number>();

function shouldFail(script: SyntheticScript): boolean {
  const fail = script.failWith;
  if (!fail || typeof fail !== 'object' || fail.times === undefined) return true;
  const key = JSON.stringify(script);
  const owed = failuresOwed.get(key) ?? fail.times;
  if (owed <= 0) return false;
  failuresOwed.set(key, owed - 1);
  return true;
}

/** A literal split into deltas of roughly a chunk's worth, so streaming still looks like streaming. */
function literalChunks(text: string): string[] {
  const size = TOKENS_PER_CHUNK * 4;
  // By code point: slicing the UTF-16 string can split an emoji into lone
  // surrogates, which Postgres refuses in jsonb, so the stream log write fails.
  const characters = [...text];
  const out: string[] = [];
  for (let at = 0; at < characters.length; at += size) out.push(characters.slice(at, at + size).join(''));
  return out.length === 0 ? [''] : out;
}

/**
 * A rough count for the prompt that came in.
 *
 * Deliberately the same 3.5-bytes-per-token heuristic the limiter reserves
 * with, so a synthetic run's reservation and its settle agree to within the
 * same error a real one does — a synthetic provider that reported perfect
 * token counts would make the reconciliation path look better than it is.
 */
function estimateInputTokens(options: LanguageModelV4CallOptions): number {
  return Math.ceil(JSON.stringify(options.prompt).length / 3.5);
}

function emptyUsage() {
  return {
    inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 0, text: 0, reasoning: 0 },
  };
}

function sleep(ms: number): Promise<void> {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

/**
 * An error shaped like the provider errors the classifier reads.
 *
 * `statusCode` and `responseHeaders` are what `@ai-sdk/provider`'s own
 * `APICallError` carries, so injection exercises the real classification path
 * rather than a synthetic branch inside it.
 */
function syntheticHttpError(fail: { status: number; retryAfterMs?: number }): Error {
  const error = new Error(`synthetic provider returned ${fail.status}`) as Error & {
    statusCode?: number;
    responseHeaders?: Record<string, string>;
  };
  error.name = 'APICallError';
  error.statusCode = fail.status;
  if (fail.status === 429) {
    error.responseHeaders = {
      'retry-after': String(Math.ceil((fail.retryAfterMs ?? 1000) / 1000)),
    };
  }
  return error;
}

function abortMidStream(): Error {
  // No `cause`, deliberately: `isUserCancellationAbort` looks for a reason on
  // the controller, and its absence is exactly what says "the socket died"
  // rather than "somebody pressed stop".
  const error = new Error('synthetic stream aborted mid-flight');
  error.name = 'AbortError';
  return error;
}

async function* streamToIterable<T>(stream: ReadableStream<T>): AsyncGenerator<T> {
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
}

/** Per-model defaults, so `synthetic-slow` is slow without a script. */
const MODEL_DEFAULTS: Record<string, SyntheticScript> = {
  'synthetic-fast': { ttftMs: 40, tokensPerSecond: 400, outputTokens: 200 },
  'synthetic-slow': { ttftMs: 800, tokensPerSecond: 20, outputTokens: 600 },
  'synthetic-toolcaller': {
    ttftMs: 80,
    tokensPerSecond: 300,
    outputTokens: 60,
    toolCalls: [{ toolName: 'read_file', input: { path: 'src/main.ts' } }],
    finishReason: 'tool-calls',
  },
  'synthetic-flaky': { ttftMs: 60, tokensPerSecond: 200, outputTokens: 120 },
};

export const syntheticPack: ProviderPack = {
  kind: 'synthetic',

  create(_credential, model) {
    return new SyntheticModel(model.externalModelId, MODEL_DEFAULTS[model.id] ?? {});
  },

  callSettings(base) {
    // Everything is honoured as given. A synthetic provider that quietly
    // corrected settings would hide the very corrections the real packs make.
    return base;
  },

  async verify() {
    // Nothing to verify: there is no key and no endpoint. Registering a
    // synthetic credential is legal and free, which is what lets a tenant be
    // provisioned for a load run with no provider account at all.
  },
};

export { SyntheticModel };

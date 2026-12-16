import type { UIMessageChunk } from 'ai';
import type { CallCredential, ModelCaller, ModelRequest, ModelStream, ModelUsage } from '../../application/ports.js';

/** One scripted model turn. */
export interface ScriptedTurn {
  text?: string;
  toolCalls?: { toolCallId?: string; toolName: string; input: unknown }[];
  finishReason?: 'stop' | 'length' | 'content-filter' | 'tool-calls' | 'error' | 'other';
  /** Thrown instead of streaming. Shaped like a provider error if `status` is given. */
  fail?: { status?: number; message: string; name?: string };
  /** Fail after emitting this many text chunks, as a dropped socket does. */
  abortAfterChunks?: number;
  /** Stop mid-stream after the text and wait for the request to be aborted, as a long generation does. */
  holdUntilAborted?: boolean;
  /** Wait for this before finishing the turn, as a long generation does while a test does something meanwhile. */
  holdUntil?: Promise<unknown>;
  /** Stop part way into the last tool call's input and wait for the abort. */
  holdInLastToolCall?: boolean;
  usage?: Partial<ModelUsage>;
}

/**
 * A model that says what it was told to say, in order.
 *
 * The test double for the whole agent loop: the harness, the orchestrator, the
 * transcript and the tool call ledger all run for real, and only the network
 * is replaced. Each call consumes the next turn; running out is a test
 * failure rather than an empty stream, because an unexpected extra call is
 * exactly the bug these tests exist to catch.
 */
export class ScriptedModelCaller implements ModelCaller {
  readonly requests: ModelRequest[] = [];
  private readonly turns: ScriptedTurn[];

  constructor(turns: ScriptedTurn[]) {
    this.turns = [...turns];
  }

  push(...turns: ScriptedTurn[]): void {
    this.turns.push(...turns);
  }

  get remaining(): number {
    return this.turns.length;
  }

  /** Whose key the scripted calls bill to. Platform unless a test says otherwise. */
  paidBy: 'tenant' | 'platform' = 'platform';

  async credential(): Promise<CallCredential> {
    return { payer: this.paidBy };
  }

  async stream(request: ModelRequest): Promise<ModelStream> {
    this.requests.push(request);
    const turn = this.turns.shift();
    if (!turn) throw new Error(`ScriptedModelCaller: no turn scripted for call ${this.requests.length}`);

    if (turn.fail && turn.abortAfterChunks === undefined) {
      throw providerError(turn.fail);
    }

    const toolCalls = (turn.toolCalls ?? []).map((call, index) => ({
      toolCallId: call.toolCallId ?? `call_${this.requests.length}_${index}`,
      toolName: call.toolName,
      input: call.input,
    }));
    const finishReason = turn.finishReason ?? (toolCalls.length > 0 ? 'tool-calls' : 'stop');
    const usage: ModelUsage = {
      inputTokens: 10,
      outputTokens: 5,
      reasoningTokens: 0,
      cacheReadInputTokens: 0,
      cacheWriteInputTokens: 0,
      ...turn.usage,
    };

    let settle: (value: Awaited<ModelStream['finish']>) => void = () => {};
    let reject: (error: unknown) => void = () => {};
    const finish = new Promise<Awaited<ModelStream['finish']>>((res, rej) => {
      settle = res;
      reject = rej;
    });

    const chunks = (async function* (): AsyncGenerator<UIMessageChunk> {
      try {
        yield { type: 'start' };
        yield { type: 'start-step' };
        const words = (turn.text ?? '').split(' ').filter(Boolean);
        if (words.length > 0) {
          yield { type: 'text-start', id: 't0' };
          let emitted = 0;
          for (const word of words) {
            if (turn.abortAfterChunks !== undefined && emitted >= turn.abortAfterChunks) {
              throw providerError(turn.fail ?? { message: 'socket hang up' });
            }
            if (request.signal.aborted) throw request.signal.reason ?? new Error('aborted');
            yield { type: 'text-delta', id: 't0', delta: `${word} ` };
            emitted += 1;
          }
          if (turn.holdUntilAborted) await abortedOf(request.signal);
          yield { type: 'text-end', id: 't0' };
        }
        for (const [index, call] of toolCalls.entries()) {
          yield { type: 'tool-input-start', toolCallId: call.toolCallId, toolName: call.toolName };
          if (turn.holdInLastToolCall && index === toolCalls.length - 1) {
            yield { type: 'tool-input-delta', toolCallId: call.toolCallId, inputTextDelta: '{"pa' };
            await abortedOf(request.signal);
          }
          yield { type: 'tool-input-available', toolCallId: call.toolCallId, toolName: call.toolName, input: call.input };
        }
        if (turn.holdUntil) await turn.holdUntil;
        yield { type: 'finish-step' };
        yield { type: 'finish', finishReason };
        settle({ finishReason, usage, providerModelId: request.modelId, credentialSource: 'platform' });
      } catch (error) {
        reject(error);
        throw error;
      }
    })();

    return { chunks, finish };
  }
}

/** Rejects with the abort reason once `signal` aborts; never resolves. */
function abortedOf(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) return reject(signal.reason ?? new Error('aborted'));
    signal.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), { once: true });
  });
}

function providerError(fail: { status?: number; message: string; name?: string }): Error {
  const error = new Error(fail.message) as Error & { statusCode?: number };
  error.name = fail.name ?? (fail.status ? 'APICallError' : 'Error');
  if (fail.status) error.statusCode = fail.status;
  return error;
}

import { Inject, Injectable } from '@nestjs/common';
import type { UIMessageChunk } from 'ai';
import { ErrorKinds, HarnessError } from '../domain/errors.js';
import { InterruptKeys, type Interrupt } from '../domain/interrupt.js';
import type { ModelCallPayload, ModelCallResolution } from '../domain/model-call.js';
import { InterruptService } from './interrupt.service.js';
import { HARNESS_STORE, type CallCredential, type HarnessStore, type ModelCaller, type ModelRequest, type ModelStream } from './ports.js';
import { STREAM_LOG, type StreamLog } from './stream-log.js';

/**
 * How long a caller may say nothing, from the call opening or from its last
 * chunk. Longer than a provider gets: the caller may be queueing the call
 * behind its own limits before the first word.
 */
export const CALLER_IDLE_TIMEOUT_MS = 10 * 60_000;

// shortcut: the step polls for the caller's chunks, two small reads at most
// every POLL_MAX_MS per call in flight. Move to RunSignals nudges if that shows up.
const POLL_MIN_MS = 25;
const POLL_MAX_MS = 400;

type Finish = Awaited<ModelStream['finish']>;

/**
 * A model the caller calls.
 *
 * The turn is written as a `model_call` interrupt holding what junction
 * would have sent a provider. The caller makes the call with its own key,
 * posts the answer's chunks to the interrupt as they stream, and resolves it
 * with how the call finished. To the step this is one more stream: the
 * chunks are read back from the log the caller's posts land in, so the pod
 * the caller reaches need not be the pod making the turn.
 *
 * The step stays running while the caller works, as it does while a
 * provider streams. An attempt that ends without an answer closes its call,
 * and the next attempt opens another.
 */
@Injectable()
export class CallerModelCaller implements ModelCaller {
  constructor(
    private readonly interrupts: InterruptService,
    @Inject(HARNESS_STORE) private readonly store: HarnessStore,
    @Inject(STREAM_LOG) private readonly log: StreamLog,
  ) {}

  /** The caller's key, which junction never sees: the call is the tenant's. */
  async credential(): Promise<CallCredential> {
    return { payer: 'tenant' };
  }

  async stream(request: ModelRequest): Promise<ModelStream> {
    const call = await this.open(request);
    let settle: { resolve: (value: Finish) => void; reject: (error: unknown) => void } | null = null;
    const finish = new Promise<Finish>((resolve, reject) => {
      settle = { resolve, reject };
    });
    // A caller of `stream` that reads the chunks first must not have this reported as unhandled.
    finish.catch(() => undefined);
    return {
      chunks: this.answer(call, request.signal, settle!),
      finish,
      // The stream below ends itself at the limit; the step's own timer is the backstop.
      idleTimeoutMs: CALLER_IDLE_TIMEOUT_MS + 30_000,
    };
  }

  /** Opens this attempt's call, after closing one an earlier attempt of the step left open. */
  private async open(request: ModelRequest): Promise<Interrupt> {
    const { origin } = request;
    let asked = 0;
    let latest: Interrupt | null = null;
    for (;;) {
      const found = await this.store.findInterrupt(origin.runId, InterruptKeys.modelCall(origin.frameKey, asked + 1));
      if (!found) {
        break;
      }
      latest = found;
      asked += 1;
    }
    if (latest?.status === 'open') {
      await this.interrupts.fire(latest, 'expired');
    }
    const payload: ModelCallPayload = {
      modelId: request.modelId,
      externalModelId: request.model.externalModelId,
      request: {
        ...(request.system !== undefined ? { system: request.system } : {}),
        messages: request.messages,
        tools: request.tools,
        ...(request.settings ? { settings: request.settings } : {}),
        ...(request.outputSchema ? { outputSchema: request.outputSchema } : {}),
      },
    };
    const [opened] = await this.interrupts.open([
      {
        runId: origin.runId,
        rootRunId: origin.rootRunId,
        tenantId: request.tenantId,
        frameId: origin.frameId,
        kind: 'model_call',
        key: InterruptKeys.modelCall(origin.frameKey, asked + 1),
        payload: { ...payload },
      },
    ]);
    if (!opened) {
      throw HarnessError.retryable(ErrorKinds.ModelError, 'The model call could not be opened.');
    }
    return opened;
  }

  /** The caller's chunks as they land, ending when the call is resolved. */
  private async *answer(
    call: Interrupt,
    signal: AbortSignal,
    finish: { resolve: (value: Finish) => void; reject: (error: unknown) => void },
  ): AsyncGenerator<UIMessageChunk> {
    let seq = 0;
    let wait = POLL_MIN_MS;
    let heardAt = Date.now();
    let answered = false;
    try {
      for (;;) {
        // The step reports the cancel itself once the stream ends.
        if (signal.aborted) {
          return;
        }
        const landed = (await this.log.read(call.id, seq)) ?? [];
        for (const entry of landed) {
          seq = entry.seq;
          yield entry.chunk;
        }
        if (landed.length > 0) {
          wait = POLL_MIN_MS;
          heardAt = Date.now();
          continue;
        }
        const now = await this.store.getInterrupt(call.id);
        if (!now || now.status !== 'open') {
          // What landed between the read above and the resolve.
          for (const entry of (await this.log.read(call.id, seq)) ?? []) {
            yield entry.chunk;
          }
          answered = true;
          finish.resolve(finishOf(now, call));
          return;
        }
        if (Date.now() - heardAt > CALLER_IDLE_TIMEOUT_MS) {
          throw HarnessError.retryable(ErrorKinds.StreamStalled, `The caller sent nothing for ${CALLER_IDLE_TIMEOUT_MS / 1000}s.`);
        }
        await sleep(wait, signal);
        wait = Math.min(wait * 2, POLL_MAX_MS);
      }
    } catch (error) {
      finish.reject(error);
      throw error;
    } finally {
      if (!answered) {
        finish.reject(HarnessError.retryable(ErrorKinds.ModelError, 'The model call ended before the caller answered it.'));
        await this.close(call.id);
      }
    }
  }

  /** Never throws: the attempt is already over, and the next one closes what this could not. */
  private async close(id: string): Promise<void> {
    try {
      const now = await this.store.getInterrupt(id);
      if (now?.status === 'open') {
        await this.interrupts.fire(now, 'expired');
      }
    } catch {
      // Left open; `open` closes it when the step runs again.
    }
  }
}

/** How the call finished, as the caller reported it; thrown when it reported an error or never answered. */
function finishOf(resolved: Interrupt | null, call: Interrupt): Finish {
  if (!resolved || resolved.status !== 'resolved') {
    throw HarnessError.retryable(ErrorKinds.ModelError, 'The model call was closed before the caller answered it.');
  }
  const resolution = resolved.resolution as ModelCallResolution;
  switch (resolution.outcome) {
    case 'success':
      return {
        finishReason: resolution.finishReason,
        usage: {
          inputTokens: resolution.usage.inputTokens,
          outputTokens: resolution.usage.outputTokens,
          reasoningTokens: resolution.usage.reasoningTokens ?? 0,
          cacheReadInputTokens: resolution.usage.cacheReadInputTokens ?? 0,
          cacheWriteInputTokens: resolution.usage.cacheWriteInputTokens ?? 0,
        },
        providerModelId: resolution.providerModelId ?? String(call.payload.externalModelId),
        credentialSource: 'tenant',
      };
    case 'error': {
      const message = `The caller's model call failed: ${resolution.errorText}`;
      throw resolution.retryable ? HarnessError.retryable(ErrorKinds.ModelError, message) : HarnessError.terminal(ErrorKinds.ModelError, message);
    }
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

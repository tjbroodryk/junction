import { Inject, Injectable } from '@nestjs/common';
import { Output, convertToModelMessages, jsonSchema, streamText, tool, type ToolSet } from 'ai';
import { CREDENTIAL_LOOKUP, type CredentialLookup } from '../../../credentials/application/credential-lookup.js';
import { Metrics } from '../../../observability/metrics.js';
import { packFor } from '../../../providers/index.js';
import type { CallSettings, ResolvedCredential } from '../../../providers/provider-pack.js';
import type { CatalogModel } from '../../application/model-catalog.js';
import { statusOf } from '../../domain/classify-error.js';
import { ErrorKinds, HarnessError } from '../../domain/errors.js';
import type { CallCredential, ModelCaller, ModelRequest, ModelStream, ModelUsage } from '../../application/ports.js';

/**
 * The real network: the AI SDK against a provider pack.
 *
 * Tools are declared with no `execute`, which is the premise of the whole
 * product — the SDK emits the call as a stream part and stops, and the
 * harness turns the part into an interrupt. Structured output goes through
 * `Output.object`, and the pack adjusts the call settings for its provider's
 * quirks before anything is sent.
 */
@Injectable()
export class AiSdkModelCaller implements ModelCaller {
  constructor(@Inject(CREDENTIAL_LOOKUP) private readonly credentials: CredentialLookup) {}

  async credential(tenantId: string, model: CatalogModel, run?: { runId: string; rootRunId: string }): Promise<CallCredential> {
    const resolved = await this.credentials.resolve(tenantId, model.provider, model.credential, run);
    return { payer: resolved.source, handle: resolved };
  }

  async stream(request: ModelRequest): Promise<ModelStream> {
    const info = request.model;
    const pack = packFor(info.provider);
    // Resolved by `credential` for this step; a request from elsewhere resolves its own.
    const credential = (request.credential.handle as ResolvedCredential | undefined) ?? (await this.credentials.resolve(request.tenantId, info.provider, info.credential));
    const model = pack.create(credential, info);

    const base: CallSettings = {
      ...(request.settings?.maxOutputTokens !== undefined ? { maxOutputTokens: request.settings.maxOutputTokens } : {}),
      ...(request.settings?.temperature !== undefined ? { temperature: request.settings.temperature } : {}),
      ...(request.settings?.topP !== undefined ? { topP: request.settings.topP } : {}),
      ...(request.settings?.providerOptions ? { providerOptions: request.settings.providerOptions as never } : {}),
    };
    const settings = pack.callSettings(base, info);

    const tools: ToolSet = {};
    for (const schema of request.tools) {
      tools[schema.name] = tool({
        description: schema.description,
        inputSchema: jsonSchema(schema.inputSchema as never),
      });
    }

    const converted = await convertToModelMessages(request.messages, { ignoreIncompleteToolCalls: true });
    const messages = pack.prompt ? pack.prompt(converted) : converted;

    // The provider's own error. A failed stream rejects `finishReason` and the rest with a
    // `NoOutputGeneratedError` that carries no status and no cause, so without this every
    // provider failure (a 401, a 429, an overflowing 400) would be classified as unknown.
    let failure: unknown;
    const result = streamText({
      model,
      system: request.system,
      messages,
      ...(Object.keys(tools).length > 0 ? { tools } : {}),
      ...(request.outputSchema ? { output: Output.object({ schema: jsonSchema(request.outputSchema as never) }) } : {}),
      abortSignal: request.signal,
      maxOutputTokens: settings.maxOutputTokens,
      temperature: settings.temperature,
      topP: settings.topP,
      providerOptions: settings.providerOptions as never,
      onError: ({ error }) => {
        failure ??= error;
      },
    });

    const chunks = result.toUIMessageStream({ sendStart: true, sendReasoning: true });
    const provider = info.provider;
    const startedAt = performance.now();
    const seconds = () => (performance.now() - startedAt) / 1_000;

    const finish = (async () => {
      try {
        const [finishReason, usage, response] = await Promise.all([result.finishReason, result.totalUsage, result.response]);
        const counted = toUsage(usage);
        Metrics.ModelCallDuration.observe({ provider, outcome: 'ok' }, seconds());
        const source = credential.source;
        Metrics.TokensUsed.inc({ provider, kind: 'input', credential_source: source }, counted.inputTokens);
        Metrics.TokensUsed.inc({ provider, kind: 'output', credential_source: source }, counted.outputTokens);
        Metrics.TokensUsed.inc({ provider, kind: 'cache_read', credential_source: source }, counted.cacheReadInputTokens);
        Metrics.TokensUsed.inc({ provider, kind: 'cache_write', credential_source: source }, counted.cacheWriteInputTokens);
        return {
          finishReason,
          usage: counted,
          providerModelId: response.modelId ?? info.externalModelId,
          credentialSource: credential.source,
        };
      } catch (error) {
        Metrics.ModelCallDuration.observe({ provider, outcome: 'error' }, seconds());
        const cause = failure ?? error;
        throw refusedKey(cause, credential) ?? cause;
      }
    })();

    return {
      chunks: iterate(
        chunks,
        () => Metrics.TimeToFirstToken.observe({ provider, outcome: 'ok' }, seconds()),
        // The stream's error part has only masked text; what reads the chunks gets the provider's error instead.
        () => (failure === undefined ? undefined : (refusedKey(failure, credential) ?? failure)),
      ),
      finish,
    };
  }
}

/**
 * A provider's 401 or 403 on a key a credential lookup gave. The key is
 * dropped either way, so nothing uses it again. One kept from an earlier
 * answer may simply have been rotated since: the call is retried, and asks
 * the lookup afresh. One the lookup has just handed out is the caller's bad
 * key, and the provider's refusal stands, terminal, as for a vaulted key.
 */
function refusedKey(error: unknown, credential: ResolvedCredential): HarnessError | null {
  const status = statusOf(error);
  if (!credential.callback || (status !== 401 && status !== 403)) return null;
  credential.callback.forget();
  if (!credential.callback.cached) return null;
  return HarnessError.retryable(ErrorKinds.CredentialStale, `The provider refused (${status}) a key a credential lookup gave earlier; asking the lookup again.`, { cause: error });
}

/** Content, as opposed to the stream's own bookkeeping: what a caller waiting on the first token sees. */
const CONTENT = new Set(['text-delta', 'reasoning-delta', 'tool-input-start', 'tool-input-available']);

/**
 * The chunks, noting the first content. An `error` chunk is thrown as the
 * error `failed` gives, when it gives one: the chunk's own text is masked
 * ("An error occurred."), and whether a step retries turns on the status
 * and kind of the real one.
 */
async function* iterate<T extends { type: string }>(stream: ReadableStream<T>, firstContent: () => void, failed: () => unknown): AsyncGenerator<T> {
  const reader = stream.getReader();
  let seen = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      if (value.type === 'error') {
        const error = failed();
        if (error !== undefined) throw error;
      }
      if (!seen && CONTENT.has(value.type)) {
        seen = true;
        firstContent();
      }
      yield value;
    }
  } finally {
    reader.releaseLock();
  }
}

function toUsage(usage: Awaited<ReturnType<typeof streamText>['totalUsage']>): ModelUsage {
  return {
    inputTokens: usage.inputTokens ?? 0,
    outputTokens: usage.outputTokens ?? 0,
    reasoningTokens: usage.outputTokenDetails?.reasoningTokens ?? 0,
    cacheReadInputTokens: usage.inputTokenDetails?.cacheReadTokens ?? 0,
    cacheWriteInputTokens: usage.inputTokenDetails?.cacheWriteTokens ?? 0,
  };
}

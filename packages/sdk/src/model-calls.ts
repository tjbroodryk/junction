import type { Interrupt, ModelCallChunksBody, ModelCallChunksResult, ModelCallPayload, ModelCallResolution, ResolveInterruptResult } from '@junction/shared/v1';
import { APICallError, Output, convertToModelMessages, jsonSchema, streamText, tool, type LanguageModel, type ToolSet, type UIMessageChunk } from 'ai';

/**
 * The models this process calls itself, by the id a definition names: each a
 * model deployment on the `caller` provider. Junction opens a `model_call`
 * for a turn on one and the SDK answers it with the model given here, on
 * this process's own key.
 */
export type CallerModels = Record<string, LanguageModel>;

/** What answering a call needs of the client. */
export interface ModelCallClient {
  chunks(id: string, body: ModelCallChunksBody): Promise<ModelCallChunksResult>;
  resolve(id: string, resolution: Record<string, unknown>, resolvedBy?: string): Promise<ResolveInterruptResult>;
}

/** The most chunks held back before a post, and the longest they wait for company. */
const BATCH_MAX = 64;
const BATCH_MS = 100;

/**
 * Makes one model call for junction: streams `model` on the call's request,
 * posts the chunks as they come, and resolves the call with how it finished.
 * A provider error resolves it as an error, retryable when the provider
 * says so; junction's retry policy decides what happens next.
 */
export async function answerModelCall(call: Interrupt, model: LanguageModel, client: ModelCallClient, signal: AbortSignal): Promise<void> {
  const { request } = call.payload as unknown as ModelCallPayload;
  // Answered already: an event for a call that has since closed.
  if (!request) {
    return;
  }
  // Junction closing the call (a cancel, a retry) stops the provider call too.
  const closed = new AbortController();
  const stopped = AbortSignal.any([signal, closed.signal]);
  // The stream's error chunk carries only masked text; `onError` has the provider's own.
  let failure: unknown;
  let resolution: ModelCallResolution;
  try {
    const tools: ToolSet = {};
    for (const schema of request.tools) {
      // No `execute`: the model's tool calls go back to junction, which hands them out.
      tools[schema.name] = tool({ description: schema.description, inputSchema: jsonSchema(schema.inputSchema as never) });
    }
    const result = streamText({
      model,
      system: request.system,
      messages: await convertToModelMessages(request.messages, { ignoreIncompleteToolCalls: true }),
      ...(request.tools.length > 0 ? { tools } : {}),
      ...(request.outputSchema ? { output: Output.object({ schema: jsonSchema(request.outputSchema as never) }) } : {}),
      abortSignal: stopped,
      maxOutputTokens: request.settings?.maxOutputTokens,
      temperature: request.settings?.temperature,
      topP: request.settings?.topP,
      providerOptions: request.settings?.providerOptions as never,
      onError: ({ error }) => {
        failure ??= error;
      },
    });

    let seq = 1;
    let batch: UIMessageChunk[] = [];
    let sentAt = Date.now();
    const flush = async () => {
      if (batch.length === 0) {
        return;
      }
      const chunks = batch;
      batch = [];
      const { applied } = await client.chunks(call.id, { chunks: chunks as unknown as Record<string, unknown>[], seq });
      if (!applied) {
        closed.abort();
      }
      seq += chunks.length;
      sentAt = Date.now();
    };
    for await (const chunk of result.toUIMessageStream({ sendStart: true, sendReasoning: true })) {
      if (chunk.type === 'error') {
        throw failure ?? new Error(chunk.errorText);
      }
      if (stopped.aborted) {
        return;
      }
      batch.push(chunk);
      if (batch.length >= BATCH_MAX || Date.now() - sentAt >= BATCH_MS) {
        await flush();
      }
    }
    await flush();

    const [finishReason, usage, response] = await Promise.all([result.finishReason, result.totalUsage, result.response]);
    resolution = {
      outcome: 'success',
      finishReason,
      usage: {
        inputTokens: usage.inputTokens ?? 0,
        outputTokens: usage.outputTokens ?? 0,
        reasoningTokens: usage.outputTokenDetails?.reasoningTokens ?? 0,
        cacheReadInputTokens: usage.inputTokenDetails?.cacheReadTokens ?? 0,
        cacheWriteInputTokens: usage.inputTokenDetails?.cacheWriteTokens ?? 0,
      },
      ...(response.modelId ? { providerModelId: response.modelId } : {}),
    };
  } catch (error) {
    // Stopped from this side, or the call closed under it: there is nothing left to answer.
    if (stopped.aborted) {
      return;
    }
    const cause = failure ?? error;
    resolution = {
      outcome: 'error',
      errorText: cause instanceof Error ? cause.message : String(cause),
      ...(APICallError.isInstance(cause) && cause.isRetryable ? { retryable: true } : {}),
    };
  }
  await client.resolve(call.id, { ...resolution }, 'sdk');
}

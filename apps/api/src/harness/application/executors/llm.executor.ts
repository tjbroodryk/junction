import { Inject, Injectable, Logger } from '@nestjs/common';
import type { FallbackPlugin, UIMessage } from '@junction/shared/v1';
import { isDynamicToolUIPart, isStaticToolUIPart, readUIMessageStream, type UIMessageChunk } from 'ai';
import { AttemptId } from '../../../kernel/index.js';
import { MODEL_HEALTH, type ModelHealth } from '../../../plugins/application/model-health.js';
import { DEFAULT_BREAKER, DEFAULT_TRIGGERS, nextModel, triggerOf } from '../../../plugins/domain/fallback.js';
import { classify } from '../../domain/classify-error.js';
import { ErrorKinds, HarnessError, StepCancelled } from '../../domain/errors.js';
import { validate } from '../../domain/json.js';
import { estimateTokens, renderForModel } from '../../domain/compaction.js';
import { TurnContexts, turnOf, type ResolvedTurnContext } from '../turn-contexts.js';
import { streamEnd, type LlmStepInput, type LlmStepOutput, type RequestedToolCall, type StreamEnd } from '../../domain/llm.js';
import { StepKinds, type Step, type StepContext, type StepExecutor, type StepOutcome, type StepScratch } from '../../domain/orchestrator.js';
import type { ResourceClaim, Usage } from '../../domain/resources.js';
import type { Frame } from '../../domain/frame.js';
import { CANCELLED_CALL, settleUnanswered, turnMessageId } from '../../domain/turn-message.js';
import { LlmResource, PLATFORM_OWNER, llmKey } from '../../../limits/domain/resource-key.js';
import { MODEL_CATALOG, type CatalogModel, type ModelCatalog } from '../model-catalog.js';
import {
  LLM_CACHE,
  MODEL_CALLER,
  TRANSCRIPT_STORE,
  type CallCredential,
  type LlmCache,
  type ModelCallOrigin,
  type ModelCaller,
  type ModelStream,
  type ModelUsage,
  type TranscriptStore,
} from '../ports.js';
import { cacheKey, cachePluginOf, expiry, type CachedTurn } from '../../domain/llm-cache.js';
import type { Run } from '../../domain/run.js';
import { RunSignals } from '../run-signals.js';
import { STREAM_LOG, type LoggedChunk, type StreamLog } from '../stream-log.js';
import { USAGE_LEDGER, recordModelCall, type UsageLedger } from '../usage.js';

/** A provider that says nothing for this long is treated as gone. A stream may name a limit of its own. */
const IDLE_TIMEOUT_MS = 90_000;
/** How often the message being built is flushed as a crash floor. */
const SNAPSHOT_EVERY_MS = 2_000;
/** The longest a streamed chunk waits to be written to the stream log, where readers see it. */
const FLUSH_AFTER_MS = 50;

/**
 * One model call on the tenant's keys, and on `platform::` keys as well when
 * the platform's key pays. Output reserves the ceiling and settles what was
 * generated; cache meters are report-only. The input estimate is rough; the
 * provider's count settles it.
 */
/**
 * Refuses a turn the model cannot take, before anything is sent: terminal,
 * since asking again asks the same thing. A structured-only model needs an
 * output schema and no tools; a model without tools takes none.
 */
/** Whether `model` can take this turn at all; the fallback plugin passes over one that can't. */
function capable(model: CatalogModel, input: Pick<LlmStepInput, 'tools' | 'outputSchema'>): boolean {
  try {
    assertCapable(model, input);
    return true;
  } catch {
    return false;
  }
}

function fallbackOf(input: LlmStepInput): FallbackPlugin | null {
  const plugin = input.plugins?.find((candidate) => candidate.kind === 'fallback');
  return plugin?.kind === 'fallback' ? plugin : null;
}

/** A model's breaker: shared by every tenant for a platform model, a tenant's own for its own. */
function healthKey(tenantId: string, model: CatalogModel): string {
  return model.owner === 'tenant' ? `${tenantId}/${model.id}` : model.id;
}

export function assertCapable(model: CatalogModel, input: Pick<LlmStepInput, 'tools' | 'outputSchema'>): void {
  const tools = input.tools?.length ?? 0;
  if (model.capabilities.structuredOnly) {
    if (tools > 0) throw HarnessError.terminal(ErrorKinds.ModelUnsupported, `${model.id} answers only with structured output and cannot be given tools.`);
    if (!input.outputSchema) {
      throw HarnessError.terminal(ErrorKinds.ModelUnsupported, `${model.id} answers only with structured output: give the agent or llm node an output schema.`);
    }
  }
  if (!model.capabilities.tools && tools > 0) throw HarnessError.terminal(ErrorKinds.ModelUnsupported, `${model.id} does not take tools.`);
}

/** A model call's model and whose key it uses, resolved once for a step. */
export interface PreparedCall {
  model: CatalogModel;
  credential: CallCredential;
}

/**
 * The model and credential for a call to `modelId`, resolved once per step:
 * `claims` and `execute` of one step share the scratch, so the claim's payer
 * is the call's payer, and the catalog and credential are read once rather
 * than by each thing that needs them. A step that parks gets a new scratch,
 * and resolves again when it resumes.
 */
export async function prepareCall(
  models: ModelCaller,
  catalog: ModelCatalog,
  run: Pick<Run, 'id' | 'tenantId' | 'rootRunId'>,
  modelId: string,
  scratch?: StepScratch,
): Promise<PreparedCall> {
  const key = `call:${modelId}`;
  const held = scratch?.get(key) as PreparedCall | undefined;
  if (held) return held;
  const model = await catalog.require(run.tenantId, modelId);
  const prepared = { model, credential: await models.credential(run.tenantId, model, { runId: run.id, rootRunId: run.rootRunId }) };
  scratch?.set(key, prepared);
  return prepared;
}

/** The step a model call is made for, as the call is told it. */
export function originOf(run: Pick<Run, 'id' | 'rootRunId'>, frame: Pick<Frame, 'id' | 'key'>): ModelCallOrigin {
  return { runId: run.id, rootRunId: run.rootRunId, frameId: frame.id, frameKey: frame.key };
}

export function modelCallClaims(
  { model, credential }: PreparedCall,
  tenantId: string,
  modelId: string,
  prompt: { inputTokens: number; maxOutputTokens?: number },
): ResourceClaim[] {
  const estimates: Record<LlmResource, number> = {
    [LlmResource.ApiCall]: 1,
    [LlmResource.InputTokens]: prompt.inputTokens,
    [LlmResource.OutputTokens]: prompt.maxOutputTokens ?? model.maxOutputTokens,
    [LlmResource.CacheReadInputTokens]: 0,
    [LlmResource.CacheWriteInputTokens]: 0,
  };
  const owners = [tenantId];
  if (credential.payer === 'platform') owners.push(PLATFORM_OWNER);
  return owners.flatMap((owner) =>
    Object.entries(estimates).map(([meter, estimate]) => ({
      key: llmKey(owner, model.provider, modelId, meter as LlmResource),
      meter,
      estimate,
    })),
  );
}

/** The provider's usage, by the meters model-call claims are declared in. */
export function llmUsage(usage: ModelUsage): Usage {
  return {
    [LlmResource.ApiCall]: 1,
    [LlmResource.InputTokens]: usage.inputTokens,
    [LlmResource.OutputTokens]: usage.outputTokens,
    [LlmResource.CacheReadInputTokens]: usage.cacheReadInputTokens,
    [LlmResource.CacheWriteInputTokens]: usage.cacheWriteInputTokens,
  };
}

interface Checkpoint extends Record<string, unknown> {
  attemptId: string;
  messageId: string;
  modelId: string;
  /** Attempts on `modelId` so far, this one included: what the fallback plugin counts. */
  attemptsOnModel?: number;
  finished: boolean;
  result?: LlmStepOutput;
}

/** The scratch entry `claims` leaves the prompt in. */
const PROMPT = 'llm:prompt';

/** What one call sends: the messages with the context spliced in, the system prompt with its addition, the tools offered. */
type Prompt = ResolvedTurnContext;

/**
 * One model call, recorded.
 *
 * The shape of this executor is dictated by one failure: the process dying
 * between the provider finishing and the frame being marked done. The
 * checkpoint is written before the call with the ids the attempt will use,
 * and again after the call with the result; a later attempt that finds a
 * finished checkpoint returns it rather than calling the model twice, and one
 * that finds an unfinished one abandons the partial message it left behind.
 *
 * The stream is tee'd three ways while it runs — into the chunk log for SSE
 * readers, into the message being assembled, and into a periodic snapshot —
 * and watched by an idle timer that turns a silent provider into a retryable
 * error rather than a frame that holds its lease until the heat death of the
 * pod.
 */
@Injectable()
export class LlmExecutor implements StepExecutor {
  readonly kind: string = StepKinds.llm;
  private readonly logger = new Logger(LlmExecutor.name);

  constructor(
    @Inject(MODEL_CALLER) private readonly models: ModelCaller,
    @Inject(MODEL_CATALOG) private readonly catalog: ModelCatalog,
    @Inject(TRANSCRIPT_STORE) private readonly transcript: TranscriptStore,
    @Inject(STREAM_LOG) private readonly streamLog: StreamLog,
    private readonly signals: RunSignals,
    @Inject(LLM_CACHE) private readonly cache: LlmCache,
    @Inject(USAGE_LEDGER) private readonly usage: UsageLedger,
    @Inject(MODEL_HEALTH) private readonly health: ModelHealth,
    private readonly contexts: TurnContexts,
  ) {}

  async execute(step: Step, context: StepContext): Promise<StepOutcome> {
    const attempt: { model?: CatalogModel } = {};
    try {
      return await this.turn(step, context, attempt);
    } catch (error) {
      const input = step.input as LlmStepInput;
      await this.noteOutage(context, input, attempt.model, error);
      const explained = overflowExplained(error, input);
      // An overflow is terminal unless the fallback plugin has a bigger window to move to.
      if (explained instanceof HarnessError && explained.kind === ErrorKinds.ContextOverflow && (await this.roomier(context.run.tenantId, input, attempt.model))) {
        throw HarnessError.retryable(ErrorKinds.ContextOverflow, explained.message, { cause: error, retryAfterMs: 0 });
      }
      throw explained;
    }
  }

  private async turn(step: Step, context: StepContext, attempt: { model?: CatalogModel }): Promise<StepOutcome> {
    const input = step.input as LlmStepInput;
    const { run, frame } = context;

    const previous = frame.checkpoint as Checkpoint | null;
    if (previous?.finished && previous.result) {
      return { output: previous.result, turn: true, usage: llmUsage(previous.result.usage) };
    }
    if (previous?.messageId && input.conversationId) {
      // A partial from an attempt that died. Marked rather than deleted, so
      // every prompt built afterwards skips it.
      await this.transcript.abandonMessage(input.conversationId, previous.messageId);
    }

    const { modelId, attemptsOnModel } = await this.modelFor(run.tenantId, input, frame);
    if (modelId !== input.model) {
      this.logger.log(`run ${run.id} ${frame.key}: falling back ${input.model} → ${modelId} on attempt ${frame.attempt}`);
    }
    const prepared = await prepareCall(this.models, this.catalog, run, modelId, context.scratch);
    const { model } = prepared;
    attempt.model = model;
    // A model that cannot follow a schema is not asked to; the extract pass, on
    // the structured-output plugin's model when the run has one, writes the JSON.
    const outputSchema = model.capabilities.structuredOutput === false ? undefined : input.outputSchema;

    const attemptId = AttemptId.create().value;
    const messageId = turnMessageId(frame.id, frame.attempt);
    const checkpoint: Checkpoint = { attemptId, messageId, modelId, attemptsOnModel, finished: false };
    await context.checkpoint(checkpoint);

    // What `claims` read in this same call, unless a partial was abandoned since.
    const claimed = previous?.messageId ? undefined : (context.scratch?.get(PROMPT) as Prompt | undefined);
    const prompt = claimed ?? (await this.prompt(input, context));
    const { messages, system, tools } = prompt;
    // With the context's tools in: a model without tools cannot take a skill's either.
    assertCapable(model, { tools, outputSchema: input.outputSchema });
    const { key, hit } = await this.lookup(input, run.tenantId, modelId, prompt);

    let chunks: AsyncIterable<UIMessageChunk>;
    let finishing: Promise<StreamEnd<Awaited<ModelStream['finish']>>>;
    let idleTimeoutMs = IDLE_TIMEOUT_MS;
    // What streamed, kept to be cached once the turn is known to be good.
    const recorded: UIMessageChunk[] = [];
    if (hit) {
      // Streamed again exactly as it first streamed, so a reader cannot tell
      // a hit from a call except by how fast it is.
      chunks = replay(hit.chunks);
      finishing = Promise.resolve({
        kind: 'done',
        value: { finishReason: hit.finishReason, usage: NO_USAGE, providerModelId: hit.modelId, credentialSource: 'platform' },
      });
    } else {
      const stream = await this.models.stream({
        tenantId: run.tenantId,
        modelId,
        model,
        credential: prepared.credential,
        system,
        messages,
        tools,
        settings: input.settings,
        outputSchema,
        origin: originOf(run, frame),
        signal: context.signal,
      });
      // `finish` rejects when the stream does; settling it up front keeps
      // that rejection from being reported as unhandled while `consume` is
      // the one that surfaces it.
      finishing = streamEnd(stream.finish);
      idleTimeoutMs = stream.idleTimeoutMs ?? IDLE_TIMEOUT_MS;
      chunks = key ? tee(stream.chunks, recorded) : stream.chunks;
    }

    const assembled = await this.consume(chunks, {
      run,
      attemptId,
      messageId,
      conversationId: input.conversationId ?? null,
      tenantId: run.tenantId,
      hidden: input.hidden === true,
      idleTimeoutMs,
      signal: context.signal,
      heartbeat: context.heartbeat,
    });

    const finished = await finishing;
    if (finished.kind === 'failed') throw finished.error;
    const finish = finished.value;
    if (!hit) {
      await recordModelCall(this.usage, model, {
        id: `${frame.id}:${frame.attempt}`,
        tenantId: run.tenantId,
        modelId,
        credentialSource: finish.credentialSource,
        usage: finish.usage,
      });
    }

    const position = input.conversationId
      ? await this.transcript.snapshotAssistant(run.tenantId, input.conversationId, assembled.message, assembled.revision + 1, 'ready', attemptId)
      : null;

    const text = assembled.message.parts
      .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
      .map((part) => part.text)
      .join('');

    const result: LlmStepOutput = {
      attemptId,
      messageId,
      position,
      modelId,
      finishReason: finish.finishReason,
      text,
      toolCalls: assembled.toolCalls,
      usage: finish.usage,
      cached: hit !== null,
    };
    if (prompt.record) {
      // The callback's tools the model called go on the record, so dispatch
      // hands out what the turn offered, however the endpoint answers later.
      const called = new Set(assembled.toolCalls.map((call) => call.toolName));
      const contextTools = prompt.contextTools.filter((tool) => called.has(tool.name));
      result.context = { ...prompt.record, ...(contextTools.length > 0 ? { tools: contextTools } : {}) };
    }

    if (input.outputSchema && finish.finishReason === 'stop') {
      const structured = parseStructured(text, input.outputSchema);
      if (structured.ok) {
        result.structured = structured.value;
      } else if (this.kind === StepKinds.extract) {
        // A stop with bad JSON is worth a re-sample; a length or filter stop
        // fails the same way every time and is reported by the orchestrator.
        throw HarnessError.retryable(ErrorKinds.OutputInvalid, `The model's JSON did not match the schema: ${structured.problem}`);
      }
    }

    // Only a turn that ended the way turns are meant to: a length, filter or
    // error stop would be a bad answer kept for a day.
    if (key && !hit && (finish.finishReason === 'stop' || finish.finishReason === 'tool-calls')) {
      await this.remember(run.tenantId, key, input, {
        chunks: recorded,
        finishReason: finish.finishReason,
        modelId,
        inputTokens: finish.usage.inputTokens,
        outputTokens: finish.usage.outputTokens,
      });
    }

    await context.checkpoint({ ...checkpoint, finished: true, result });
    // A hit called nothing, so there is nothing to settle; it claimed nothing either.
    return { output: result, turn: true, ...(hit ? {} : { usage: llmUsage(finish.usage) }) };
  }

  /** One model call, priced on the prompt the model will actually be sent. Nothing at all when the cache will answer. */
  async claims(step: Step, { run, frame, scratch }: { run: Run; frame: Frame; scratch?: StepScratch }): Promise<ResourceClaim[]> {
    const input = step.input as LlmStepInput;
    const { modelId } = await this.modelFor(run.tenantId, input, frame);
    let prompt: Prompt;
    try {
      prompt = await this.prompt(input, { run, frame });
      scratch?.set(PROMPT, prompt);
    } catch (error) {
      // The context plugin's answer could not be had. Not the claim's
      // failure: `turn` asks again and fails the step the way it should,
      // retried or terminal. The claim is priced on the prompt without it.
      if (!(error instanceof HarnessError)) throw error;
      prompt = await this.prompt(input, { run, frame }, { contextPlugin: false });
    }
    if ((await this.lookup(input, run.tenantId, modelId, prompt)).hit) return [];
    const prepared = await prepareCall(this.models, this.catalog, run, modelId, scratch);
    return modelCallClaims(prepared, run.tenantId, modelId, {
      inputTokens: estimateTokens({ system: prompt.system, messages: prompt.messages, tools: prompt.tools }),
      maxOutputTokens: input.settings?.maxOutputTokens,
    });
  }

  /** The cache key, if the run has a cache plugin, and a live entry for it. A cache that fails is a miss. */
  private async lookup(input: LlmStepInput, tenantId: string, modelId: string, prompt: Prompt): Promise<{ key: string | null; hit: CachedTurn | null }> {
    const plugin = cachePluginOf(input.plugins);
    if (!plugin) return { key: null, hit: null };
    // `keyed` leaves a context plugin's block out unless the plugin says `include`; tools are always in.
    const key = cacheKey({
      scope: plugin.scope,
      modelId,
      system: prompt.keyed.system,
      messages: prompt.keyed.messages,
      tools: prompt.tools,
      settings: input.settings,
      outputSchema: input.outputSchema,
    });
    try {
      return { key, hit: await this.cache.get(tenantId, key, new Date()) };
    } catch (error) {
      this.logger.warn(`The model cache could not be read; calling the model. ${String(error)}`);
      return { key, hit: null };
    }
  }

  /** Never fails the turn: a result that could not be cached is still a result. */
  private async remember(tenantId: string, key: string, input: LlmStepInput, turn: CachedTurn): Promise<void> {
    const plugin = cachePluginOf(input.plugins);
    if (!plugin) return;
    try {
      await this.cache.put(tenantId, key, turn, expiry(plugin, new Date()));
    } catch (error) {
      this.logger.warn(`The model cache could not be written. ${String(error)}`);
    }
  }

  /**
   * What the model is sent: the transcript with its compactions applied and
   * the step's context spliced in, and the system prompt with the context's
   * addition. Built once per call: `claims` leaves it in the scratch for
   * `turn`, so the prompt that is priced is the prompt that is sent.
   */
  private async prompt(
    input: LlmStepInput,
    { run, frame, signal }: { run: Run; frame: Frame; signal?: AbortSignal },
    options: { contextPlugin?: boolean } = {},
  ): Promise<Prompt> {
    const history = input.conversationId ? renderForModel(await this.transcript.modelMessages(input.conversationId)) : input.messages ?? [];
    const plugins = options.contextPlugin === false ? input.plugins?.filter((plugin) => plugin.kind !== 'context') : input.plugins;
    return this.contexts.resolve({
      run,
      frame,
      turn: turnOf(frame),
      input: { conversationId: input.conversationId, system: input.system, model: input.model, tools: input.tools, context: input.context, plugins },
      view: history,
      tag: `${frame.id.slice(4)}_${frame.attempt}`,
      ...(signal ? { signal } : {}),
    });
  }

  /** The model this attempt calls: the primary, or its fallback once failover applies. */
  /**
   * The model this attempt calls. The turn's model, unless the run has the
   * fallback plugin: then its chain, less the models the turn cannot use
   * and those whose breaker is open, and moved along by what the last
   * attempt recorded. Pure in the frame, so claims and the call agree.
   */
  private async modelFor(tenantId: string, input: LlmStepInput, frame: Frame): Promise<{ modelId: string; attemptsOnModel: number }> {
    const previous = frame.checkpoint as Checkpoint | null;
    const last = previous?.modelId ? { modelId: previous.modelId, attemptsOnModel: previous.attemptsOnModel ?? 1, error: frame.error } : null;
    const plugin = fallbackOf(input);
    if (!plugin) return nextModel(null, [input.model], last);

    const chain = [...new Set([input.model, ...plugin.models])];
    const found = await Promise.all(chain.map((id) => this.catalog.require(tenantId, id).catch(() => null)));
    const usable = found.filter((model): model is CatalogModel => model !== null && capable(model, input));
    const healthy: CatalogModel[] = [];
    for (const model of usable) if (!(plugin.breaker !== false && (await this.health.isOpen(healthKey(tenantId, model), new Date())))) healthy.push(model);
    // With every breaker open, try the chain anyway rather than nothing.
    const candidates = (healthy.length > 0 ? healthy : usable).map((model) => model.id);
    if (candidates.length === 0) return nextModel(null, [input.model], last);
    return nextModel(plugin, candidates, last, new Map(found.flatMap((model) => (model ? [[model.id, model.contextWindow] as const] : []))));
  }

  /** Counts an outage against the model's breaker, when the run's fallback plugin keeps one. */
  private async noteOutage(context: StepContext, input: LlmStepInput, model: CatalogModel | undefined, error: unknown): Promise<void> {
    const plugin = fallbackOf(input);
    if (!plugin || plugin.breaker === false || !model) return;
    if (triggerOf({ kind: classify(error).kind }) !== 'outage') return;
    try {
      await this.health.recordOutage(healthKey(context.run.tenantId, model), new Date(), { ...DEFAULT_BREAKER, ...(plugin.breaker ?? {}) });
    } catch (failure) {
      this.logger.warn(`Could not record an outage for ${model.id}: ${String(failure)}`);
    }
  }

  /** Whether the fallback plugin has a model with a bigger window than `model` to move an overflow to. */
  private async roomier(tenantId: string, input: LlmStepInput, model: CatalogModel | undefined): Promise<boolean> {
    const plugin = fallbackOf(input);
    if (!plugin || !model || !(plugin.on ?? DEFAULT_TRIGGERS).includes('context_overflow')) return false;
    for (const id of plugin.models) {
      const next = await this.catalog.require(tenantId, id).catch(() => null);
      if (next && next.contextWindow > model.contextWindow && capable(next, input)) return true;
    }
    return false;
  }

  private async consume(
    chunks: AsyncIterable<UIMessageChunk>,
    options: {
      run: Run;
      attemptId: string;
      messageId: string;
      conversationId: string | null;
      tenantId: string;
      hidden: boolean;
      /** A stream that says nothing for this long is treated as gone. */
      idleTimeoutMs: number;
      signal: AbortSignal;
      heartbeat: () => Promise<void>;
    },
  ): Promise<{ message: UIMessage; toolCalls: RequestedToolCall[]; revision: number }> {
    let seq = 0;
    let revision = 0;
    let lastSnapshot = Date.now();
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    let stalled = false;
    let latest: UIMessage | null = null;

    const armIdle = (controller: ReadableStreamDefaultController<UIMessageChunk>) => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        stalled = true;
        controller.error(HarnessError.retryable(ErrorKinds.StreamStalled, `The provider sent nothing for ${options.idleTimeoutMs / 1000}s.`));
      }, options.idleTimeoutMs);
    };

    const logged: LoggedChunk[] = [];
    let flushTimer: ReturnType<typeof setTimeout> | null = null;
    // One flush at a time, in order: the log keeps only chunks past its last
    // seq, so a later batch landing first would drop an earlier one.
    let flushing: Promise<void> = Promise.resolve();
    let signalled: Promise<void> = Promise.resolve();
    const flushLog = (): Promise<void> => {
      if (flushTimer) clearTimeout(flushTimer);
      flushTimer = null;
      flushing = flushing.then(async () => {
        if (logged.length === 0) return;
        const batch = logged.splice(0, logged.length);
        await this.streamLog.append(options.attemptId, options.run.id, batch);
        // A nudge for SSE readers, sent on only to pods following elsewhere.
        // Never awaited into the stream: a slow broker must not slow the model.
        signalled = this.signals
          .appended(options.run, options.attemptId, batch[batch.length - 1]?.seq ?? 0)
          .catch((error: unknown) => this.logger.warn(`Could not signal stream.appended: ${String(error)}`));
      });
      return flushing;
    };
    // A slow model's words are not held back for a full batch: what has come
    // is written within FLUSH_AFTER_MS of the first of it.
    const flushSoon = () => {
      flushTimer ??= setTimeout(() => {
        void flushLog().catch((error: unknown) => this.logger.warn(`Could not write the stream log: ${String(error)}`));
      }, FLUSH_AFTER_MS);
    };

    const source = new ReadableStream<UIMessageChunk>({
      start: async (controller) => {
        armIdle(controller);
        try {
          for await (const chunk of chunks) {
            if (stalled) return;
            if (options.signal.aborted) throw new StepCancelled('cancelled');
            armIdle(controller);
            seq += 1;
            // The message id is ours, not the model caller's: a retry must
            // not collide with the row the previous attempt left.
            const rewritten: UIMessageChunk = chunk.type === 'start' ? { ...chunk, messageId: options.messageId } : chunk;
            logged.push({ seq, chunk: rewritten });
            controller.enqueue(rewritten);
            if (logged.length >= 32) await flushLog();
            else flushSoon();
          }
          if (!stalled) controller.close();
        } catch (error) {
          if (!stalled) controller.error(error);
        } finally {
          if (idleTimer) clearTimeout(idleTimer);
        }
      },
    });

    const toolCalls: RequestedToolCall[] = [];
    let streamError: unknown;
    try {
      for await (const message of readUIMessageStream({
        stream: source,
        terminateOnError: true,
        onError: (error) => {
          streamError = error;
        },
      })) {
        latest = message;
        const now = Date.now();
        if (options.conversationId && now - lastSnapshot >= SNAPSHOT_EVERY_MS) {
          lastSnapshot = now;
          revision += 1;
          await this.transcript.snapshotAssistant(options.tenantId, options.conversationId, withMeta(message, options), revision, 'streaming', options.attemptId);
          await options.heartbeat();
        }
      }
    } finally {
      await flushLog();
      // The stream is over, so waiting costs the model nothing; and the batch
      // must not sit in a timer on a Lambda about to freeze.
      await signalled;
      await this.signals.flush().catch((error: unknown) => this.logger.warn(`Could not send stream signals: ${String(error)}`));
      // Here because the reader throws when the stream is aborted.
      if (options.signal.aborted) await this.keepCancelled(latest, revision + 1, options);
    }

    // The SDK's reader ends the iteration on an error rather than throwing
    // it; the harness needs the error itself to decide whether to retry.
    if (streamError !== undefined) throw streamError;
    if (options.signal.aborted) throw new StepCancelled('cancelled');

    if (!latest) {
      throw HarnessError.retryable(ErrorKinds.EmptyStream, 'The provider produced no assistant message.');
    }

    for (const part of latest.parts) {
      if (isStaticToolUIPart(part)) {
        if (part.state === 'input-available' || part.state === 'input-streaming') {
          toolCalls.push({ toolCallId: part.toolCallId, toolName: part.type.slice('tool-'.length), input: part.input ?? {} });
        }
      }
      if (isDynamicToolUIPart(part)) {
        if (part.state === 'input-available') {
          toolCalls.push({ toolCallId: part.toolCallId, toolName: part.toolName, input: part.input ?? {} });
        }
      }
    }

    return { message: withMeta({ ...latest, id: options.messageId }, options), toolCalls, revision };
  }

  /**
   * Stopped by a cancel, what the turn got to is history rather than debris.
   * Not on a hand-over or a lost lease: another attempt follows, and
   * abandons it. Never throws: `finalize` settles the message from its last
   * snapshot if this could not be written.
   */
  private async keepCancelled(
    latest: UIMessage | null,
    revision: number,
    options: { signal: AbortSignal; conversationId: string | null; tenantId: string; messageId: string; attemptId: string; hidden: boolean },
  ): Promise<void> {
    if (!(options.signal.reason instanceof StepCancelled) || !options.conversationId || !latest) return;
    const settled = settleUnanswered(latest, CANCELLED_CALL) ?? latest;
    const metadata = { ...((settled.metadata as Record<string, unknown> | undefined) ?? {}), cancelled: true };
    const message = withMeta({ ...settled, id: options.messageId, metadata }, options);
    await this.transcript
      .snapshotAssistant(options.tenantId, options.conversationId, message, revision, 'cancelled', options.attemptId)
      .catch((error: unknown) => this.logger.warn(`Could not keep the cancelled turn's message ${options.messageId}: ${String(error)}`));
  }
}

const NO_USAGE: ModelUsage = { inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheReadInputTokens: 0, cacheWriteInputTokens: 0 };

async function* replay(chunks: readonly UIMessageChunk[]): AsyncIterable<UIMessageChunk> {
  for (const chunk of chunks) yield chunk;
}

/** Passes chunks through, keeping a copy of each. */
async function* tee(chunks: AsyncIterable<UIMessageChunk>, into: UIMessageChunk[]): AsyncIterable<UIMessageChunk> {
  for await (const chunk of chunks) {
    into.push(chunk);
    yield chunk;
  }
}

/**
 * A prompt the model refused as too long fails the turn with what the
 * caller can do about it. Junction won't cut a caller's history on its own
 * beyond its compaction policy, so this is terminal: compacting harder, or
 * starting afresh, is the caller's call.
 */
function overflowExplained(error: unknown, input: LlmStepInput): unknown {
  const classified = classify(error);
  if (classified.kind !== ErrorKinds.ContextOverflow) return error;
  const remedy = input.conversationId
    ? `Compact it with POST /v1/conversations/${input.conversationId}/compact, or start a new conversation.`
    : 'Send less.';
  return HarnessError.terminal(ErrorKinds.ContextOverflow, `The prompt is too long for ${input.model}: ${classified.message} ${remedy}`, { cause: error });
}

function withMeta(message: UIMessage, options: { hidden: boolean; attemptId: string }): UIMessage {
  const metadata = { ...((message.metadata as Record<string, unknown> | undefined) ?? {}), attemptId: options.attemptId, ...(options.hidden ? { hidden: true } : {}) };
  return { ...message, metadata };
}

/** The same step with a different name: the orchestrator's second pass for structured output. */
@Injectable()
export class ExtractExecutor extends LlmExecutor {
  override readonly kind = StepKinds.extract;
}

export function parseStructured(text: string, schema: Record<string, unknown>): { ok: true; value: unknown } | { ok: false; problem: string } {
  const trimmed = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  if (trimmed.length === 0) return { ok: false, problem: 'the response was empty' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    return { ok: false, problem: `not JSON (${error instanceof Error ? error.message : String(error)})` };
  }
  const candidate =
    parsed && typeof parsed === 'object' && !Array.isArray(parsed) && 'output' in (parsed as object) && schema.type !== 'object'
      ? (parsed as { output: unknown }).output
      : parsed;
  const problems = validate(schema, candidate);
  if (problems.length > 0) {
    return { ok: false, problem: problems.map((p) => `${p.path} ${p.message}`).join('; ') };
  }
  return { ok: true, value: candidate };
}

export type { ModelUsage };

import { Inject, Injectable } from '@nestjs/common';
import type { ResolvedPlugin, UIMessage } from '@junction/shared/v1';
import {
  SUMMARIZER_SYSTEM,
  compactionMessage,
  cutFor,
  digest,
  estimateTokens,
  markerOf,
  renderForModel,
  type CompactionMarker,
  type ResolvedCompaction,
} from '../../domain/compaction.js';
import { ErrorKinds, HarnessError } from '../../domain/errors.js';
import { streamEnd } from '../../domain/llm.js';
import type { TurnContext } from '../../domain/turn-context.js';
import { StepKinds, type Step, type StepContext, type StepExecutor, type StepOutcome } from '../../domain/orchestrator.js';
import type { ResourceClaim } from '../../domain/resources.js';
import { MODEL_CATALOG, type ModelCatalog } from '../model-catalog.js';
import { MODEL_CALLER, TRANSCRIPT_STORE, type ModelCaller, type ModelToolSchema, type ModelUsage, type TranscriptStore } from '../ports.js';
import { TurnContexts, turnOf } from '../turn-contexts.js';
import { USAGE_LEDGER, recordModelCall, type UsageLedger } from '../usage.js';
import { llmUsage, modelCallClaims, originOf, prepareCall, type PreparedCall } from './llm.executor.js';

export interface CompactStepInput {
  conversationId: string;
  policy: ResolvedCompaction;
  /** The turn's model, which summarizes when the policy names none. */
  model: string;
  /** What the turn will send besides the messages, so the size check is the turn's. */
  system?: string;
  tools?: ModelToolSchema[];
  context?: TurnContext;
  /** The run's plugins, for the context one: its block is counted too. */
  plugins?: ResolvedPlugin[];
  /** Compact whatever the size: asked for by a caller, not by the trigger. */
  force?: boolean;
}

export interface CompactStepOutput {
  compacted: boolean;
  /** The estimate of the prompt the next turn would have sent. */
  tokens: number;
  /** The same estimate after compacting. */
  tokensAfter?: number;
  messageId?: string;
  compactedCount?: number;
}

interface Planned {
  tokens: number;
  view: UIMessage[];
  cut: { older: UIMessage[]; keptFrom: UIMessage } | null;
}

/** What measuring the next turn's prompt needs: whose turn it is, for the context plugin's request. */
type Measuring = Pick<StepContext, 'run' | 'frame'> & { signal?: AbortSignal };

/** The scratch entry `claims` leaves its plan in. */
const PLANNED = 'compact:planned';

/**
 * Compacts a conversation before a turn, if its policy says the turn's
 * prompt is too big.
 *
 * Checks the size itself rather than being told: the orchestrator has no
 * transcript to measure, and planning this step is cheap when it decides
 * there is nothing to do. When it does compact, it appends one hidden marker
 * message, keyed by its frame, so a retry finds what an earlier attempt wrote.
 * A summary is a model call like any other, claimed and metered as one.
 */
@Injectable()
export class CompactExecutor implements StepExecutor {
  readonly kind = StepKinds.compact;

  constructor(
    @Inject(MODEL_CALLER) private readonly models: ModelCaller,
    @Inject(MODEL_CATALOG) private readonly catalog: ModelCatalog,
    @Inject(TRANSCRIPT_STORE) private readonly transcript: TranscriptStore,
    @Inject(USAGE_LEDGER) private readonly usage: UsageLedger,
    private readonly contexts: TurnContexts,
  ) {}

  async claims(step: Step, { run, frame, scratch }: Pick<StepContext, 'run' | 'frame' | 'scratch'>): Promise<ResourceClaim[]> {
    const input = step.input as CompactStepInput;
    if (input.policy.strategy !== 'summarize') return [];
    let planned: Planned;
    try {
      planned = await this.plan(input, { run, frame });
    } catch (error) {
      // The context plugin's answer could not be had: `execute` asks again and fails the step the way it should.
      if (!(error instanceof HarnessError)) throw error;
      return [];
    }
    scratch?.set(PLANNED, planned);
    if (!planned.cut) return [];
    const prepared = await prepareCall(this.models, this.catalog, run, summarizer(input), scratch);
    return modelCallClaims(prepared, run.tenantId, summarizer(input), {
      inputTokens: estimateTokens({ system: SUMMARIZER_SYSTEM, digest: digest(planned.cut.older) }),
      maxOutputTokens: input.policy.maxSummaryTokens,
    });
  }

  async execute(step: Step, context: StepContext): Promise<StepOutcome> {
    const input = step.input as CompactStepInput;
    const messageId = `cmp_${context.frame.id.slice(4)}`;
    // What `claims` planned in this same call, when it planned.
    const planned = context.scratch?.get(PLANNED) as Planned | undefined;
    const written = await this.transcript.message(input.conversationId, messageId);
    if (written) {
      const marker = markerOf(written.message);
      const view = planned?.view ?? renderForModel(await this.transcript.modelMessages(input.conversationId));
      return {
        output: { compacted: true, tokens: marker?.tokensBefore ?? 0, tokensAfter: await this.size(input, view, context), messageId, compactedCount: marker?.compactedCount ?? 0 } satisfies CompactStepOutput,
      };
    }

    const { tokens, view, cut } = planned ?? (await this.plan(input, context));
    if (!cut) return { output: { compacted: false, tokens, tokensAfter: tokens } satisfies CompactStepOutput };

    const marker: CompactionMarker = {
      strategy: input.policy.strategy,
      keptFromId: cut.keptFrom.id,
      compactedCount: cut.older.length,
      tokensBefore: tokens,
    };
    let usage: ModelUsage | null = null;
    if (input.policy.strategy === 'summarize') {
      const prepared = await prepareCall(this.models, this.catalog, context.run, summarizer(input), context.scratch);
      const summary = await this.summarize(context, input, prepared, cut.older);
      marker.summary = summary.text;
      usage = summary.usage;
      await recordModelCall(this.usage, prepared.model, {
        id: `${context.frame.id}:${context.frame.attempt}`,
        tenantId: context.run.tenantId,
        modelId: summarizer(input),
        credentialSource: summary.credentialSource,
        usage: summary.usage,
      });
    }
    const appended = compactionMessage(messageId, marker);
    await this.transcript.appendMessages(context.run.tenantId, input.conversationId, [appended]);
    // The view holds no markers, so this renders as the whole transcript would now.
    const after = renderForModel([...view, appended]);
    return {
      output: { compacted: true, tokens, tokensAfter: await this.size(input, after, context), messageId, compactedCount: cut.older.length } satisfies CompactStepOutput,
      ...(usage ? { usage: llmUsage(usage) } : {}),
    };
  }

  /** Whether the next turn's prompt passes the trigger (or compaction was asked for), and if so, what to compact. */
  private async plan(input: CompactStepInput, context: Measuring): Promise<Planned> {
    const view = renderForModel(await this.transcript.modelMessages(input.conversationId));
    const tokens = await this.size(input, view, context);
    if (!input.force && tokens < input.policy.maxTokens) return { tokens, view, cut: null };
    return { tokens, view, cut: cutFor(view, input.policy.keepRecent) };
  }

  /** The prompt's estimate with `view` as its messages: the turn's context counted, never cut. */
  private async size(input: CompactStepInput, view: UIMessage[], context: Measuring): Promise<number> {
    const prompt = await this.contexts.resolve({
      run: context.run,
      frame: context.frame,
      turn: turnOf(context.frame),
      input: { conversationId: input.conversationId, system: input.system, model: input.model, tools: input.tools ?? [], context: input.context, plugins: input.plugins },
      view,
      tag: 'measure',
      ...(context.signal ? { signal: context.signal } : {}),
    });
    return estimateTokens({ system: prompt.system, messages: prompt.messages, tools: prompt.tools });
  }

  private async summarize(
    { run, frame, signal }: Pick<StepContext, 'run' | 'frame' | 'signal'>,
    input: CompactStepInput,
    prepared: PreparedCall,
    older: UIMessage[],
  ): Promise<{ text: string; usage: ModelUsage; credentialSource: 'tenant' | 'platform' }> {
    const system = input.policy.instructions ? `${SUMMARIZER_SYSTEM}\n\n${input.policy.instructions}` : SUMMARIZER_SYSTEM;
    const stream = await this.models.stream({
      tenantId: run.tenantId,
      modelId: summarizer(input),
      model: prepared.model,
      credential: prepared.credential,
      system,
      messages: [{ id: 'compaction-input', role: 'user', parts: [{ type: 'text', text: digest(older) }] }],
      tools: [],
      settings: { maxOutputTokens: input.policy.maxSummaryTokens },
      origin: originOf(run, frame),
      signal,
    });
    const finishing = streamEnd(stream.finish);
    let text = '';
    for await (const chunk of stream.chunks) {
      if (chunk.type === 'text-delta') text += chunk.delta;
    }
    const finished = await finishing;
    if (finished.kind === 'failed') throw finished.error;
    const finish = finished.value;
    if (text.trim().length === 0) throw HarnessError.retryable(ErrorKinds.EmptyStream, 'The summarizer returned nothing.');
    return { text: text.trim(), usage: finish.usage, credentialSource: finish.credentialSource };
  }
}

function summarizer(input: CompactStepInput): string {
  return input.policy.model ?? input.model;
}

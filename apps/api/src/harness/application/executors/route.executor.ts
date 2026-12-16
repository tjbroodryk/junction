import { Inject, Injectable, Logger } from '@nestjs/common';
import type { ResolvedPlugin, RoutingPlugin, UIMessage } from '@junction/shared/v1';
import { estimateTokens, renderForModel } from '../../domain/compaction.js';
import type { TurnContext } from '../../domain/turn-context.js';
import { streamEnd, type RouteDecision } from '../../domain/llm.js';
import { StepKinds, type Step, type StepContext, type StepExecutor, type StepOutcome } from '../../domain/orchestrator.js';
import { MODEL_CATALOG, type ModelCatalog } from '../model-catalog.js';
import { MODEL_CALLER, TRANSCRIPT_STORE, type ModelCaller, type ModelToolSchema, type TranscriptStore } from '../ports.js';
import { TurnContexts, turnOf } from '../turn-contexts.js';
import { USAGE_LEDGER, recordModelCall, type UsageLedger } from '../usage.js';
import { originOf, prepareCall } from './llm.executor.js';

export interface RouteStepInput {
  conversationId?: string;
  system?: string;
  /** What the definition asked for, and what is kept when nothing better is found. */
  model: string;
  /** The tools the turn offers. */
  tools: ModelToolSchema[];
  outputSchema: boolean;
  /** What the turn sends beside the transcript, counted into the prompt the rules see. */
  context?: TurnContext;
  /** The run's plugins, for the context one: its block is counted too. */
  plugins?: ResolvedPlugin[];
  plugin: RoutingPlugin & ResolvedPlugin;
}

const DEFAULT_QUESTION = 'Which model should answer the next turn of this conversation?';

/**
 * The routing plugin's choice of model for one turn: the first rule that
 * matches, else what the classifier picks, else the model the definition
 * named. Its output is the decision, which the turn then reads, so a retried
 * or resumed turn calls the model this chose rather than choosing again.
 * Nothing here fails the run: a classifier that errors keeps the model asked for.
 */
@Injectable()
export class RouteExecutor implements StepExecutor {
  readonly kind = StepKinds.route;
  private readonly logger = new Logger(RouteExecutor.name);

  constructor(
    @Inject(MODEL_CALLER) private readonly models: ModelCaller,
    @Inject(MODEL_CATALOG) private readonly catalog: ModelCatalog,
    @Inject(TRANSCRIPT_STORE) private readonly transcript: TranscriptStore,
    @Inject(USAGE_LEDGER) private readonly usage: UsageLedger,
    private readonly contexts: TurnContexts,
  ) {}

  async execute(step: Step, context: StepContext): Promise<StepOutcome> {
    const input = step.input as RouteStepInput;
    const messages = input.conversationId ? renderForModel(await this.transcript.modelMessages(input.conversationId)) : [];
    // The prompt the turn will send, context and all; the classifier below reads the conversation alone.
    const prompt = await this.contexts.resolve({
      run: context.run,
      frame: context.frame,
      turn: turnOf(context.frame),
      input: { conversationId: input.conversationId, system: input.system, model: input.model, tools: input.tools, context: input.context, plugins: input.plugins },
      view: messages,
      tag: 'route',
      signal: context.signal,
    });
    const promptTokens = estimateTokens({ system: prompt.system, messages: prompt.messages, tools: prompt.tools });

    const rules = input.plugin.rules ?? [];
    for (const [index, rule] of rules.entries()) {
      const { when } = rule;
      const matches =
        (when.maxPromptTokens === undefined || promptTokens <= when.maxPromptTokens) &&
        (when.minPromptTokens === undefined || promptTokens >= when.minPromptTokens) &&
        (when.tools === undefined || when.tools === prompt.tools.length > 0) &&
        (when.outputSchema === undefined || when.outputSchema === input.outputSchema);
      if (matches) return { output: decision(input.model, rule.model, `rule:${index}`) };
    }

    const classifier = input.plugin.classifier;
    if (!classifier) return { output: decision(input.model, input.model, 'no-match') };
    try {
      const picked = await this.classify(context, input, classifier, messages);
      if (!picked.model || !(picked.model in classifier.models)) return { output: decision(input.model, input.model, 'classifier:unknown') };
      if (classifier.minConfidence !== undefined && picked.confidence !== undefined && picked.confidence < classifier.minConfidence) {
        return { output: decision(input.model, input.model, 'classifier:unsure', picked.confidence) };
      }
      return { output: decision(input.model, picked.model, 'classifier', picked.confidence) };
    } catch (error) {
      this.logger.warn(`run ${context.run.id}: the routing classifier failed, keeping ${input.model}: ${String(error)}`);
      return { output: decision(input.model, input.model, 'classifier:failed') };
    }
  }

  /** Asks the classifier which of the plugin's models fits, with its confidence when it reports one. */
  private async classify(context: StepContext, input: RouteStepInput, classifier: NonNullable<RoutingPlugin['classifier']>, messages: UIMessage[]) {
    const tenantId = context.run.tenantId;
    const prepared = await prepareCall(this.models, this.catalog, context.run, classifier.model, context.scratch);
    const { model } = prepared;
    const question = classifier.question ?? DEFAULT_QUESTION;
    // TypeSafe answers a choice with a confidence; any other model gets the options as an enum.
    const property =
      model.provider === 'typesafe'
        ? { type: 'object', 'x-typesafe': { type: 'choice', instructions: question, criteria: classifier.models } }
        : { type: 'string', description: question, oneOf: Object.entries(classifier.models).map(([id, description]) => ({ const: id, description })) };
    const stream = await this.models.stream({
      tenantId,
      modelId: classifier.model,
      model,
      credential: prepared.credential,
      ...(model.provider === 'typesafe' ? {} : { system: `You route requests. ${question} Answer with one of the listed model ids.` }),
      messages: messages.length > 0 ? messages : [{ id: 'route', role: 'user', parts: [{ type: 'text', text: input.system ?? '' }] }],
      tools: [],
      outputSchema: { type: 'object', properties: { model: property }, required: ['model'] },
      origin: originOf(context.run, context.frame),
      signal: context.signal,
    });
    const finishing = streamEnd(stream.finish);
    let text = '';
    for await (const chunk of stream.chunks) if (chunk.type === 'text-delta') text += chunk.delta;
    const finished = await finishing;
    if (finished.kind === 'failed') throw finished.error;
    const finish = finished.value;
    await recordModelCall(this.usage, model, {
      id: `${context.frame.id}:${context.frame.attempt}`,
      tenantId,
      modelId: classifier.model,
      credentialSource: finish.credentialSource,
      usage: finish.usage,
    });

    const answer = (JSON.parse(text.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '')) as { model?: unknown }).model;
    if (answer && typeof answer === 'object') {
      const typed = answer as { choice?: unknown; confidence?: unknown };
      return { model: typeof typed.choice === 'string' ? typed.choice : undefined, confidence: typeof typed.confidence === 'number' ? typed.confidence : undefined };
    }
    return { model: typeof answer === 'string' ? answer : undefined, confidence: undefined };
  }
}

function decision(from: string, to: string, reason: string, confidence?: number): RouteDecision {
  return { from, to, reason, ...(confidence !== undefined ? { confidence } : {}) };
}

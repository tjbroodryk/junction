import type { LongPromptPrice, ModelCapabilities, Provider } from '@junction/shared/v1';

export interface SupportedModel {
  id: string;
  /** Where it is called when it is named directly. */
  provider: Provider;
  externalModelId: string;
  /**
   * The providers a model deployment of it may run on: its own, plus any that host
   * the same model under a name of the operator's choosing (OpenAI's models
   * on Azure). Defaults to its own provider alone.
   */
  deployableOn?: Provider[];
  /** What another provider calls it, where that is fixed: a Bedrock deployment of it then needs no `deployment`. */
  externalIds?: Partial<Record<Provider, string>>;
  displayName: string;
  capabilities: ModelCapabilities;
  contextWindow: number;
  maxOutputTokens: number;
  /** Price per million tokens, in whole currency units. */
  inputCostPerMTok: number;
  outputCostPerMTok: number;
  longPrompt?: LongPromptPrice;
  synthetic?: boolean;
}

const FULL: ModelCapabilities = { tools: true, images: true, reasoning: true, system: true, structuredOutput: true };

/** A Claude model: 1M context and 128K output unless it says otherwise, deployable on Bedrock as `anthropic.<id>`. */
function claude(id: string, displayName: string, price: { input: number; output: number }): SupportedModel {
  return {
    id,
    provider: 'anthropic',
    externalModelId: id,
    deployableOn: ['anthropic', 'bedrock'],
    externalIds: { bedrock: `anthropic.${id}` },
    displayName,
    capabilities: FULL,
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    inputCostPerMTok: price.input,
    outputCostPerMTok: price.output,
  };
}
const TEXT_ONLY: ModelCapabilities = { tools: true, images: false, reasoning: false, system: true, structuredOutput: true };

/**
 * Every model junction supports, in git: the code knows how to call each one
 * and what it can do, and nothing outside this list can be called. A
 * deployment config enables a subset and points old ids at new ones; a tenant
 * or the platform can register a deployment of one (an Azure deployment of a
 * GPT model) under a name of its own; neither can add a model, nor change
 * what one can do or costs. A new model or a price change ships with a
 * deploy.
 *
 * `id` is ours, `externalModelId` is theirs. Providers re-date their
 * snapshots without warning; when they do, only the second column moves.
 */
export const SUPPORTED_MODELS: readonly SupportedModel[] = [
  // ── Anthropic ───────────────────────────────────────────────────────────
  //
  // Prices and limits from platform.claude.com/docs (models overview and
  // pricing), October 2026. Claude ids are pinned snapshots from the 4.6
  // generation on, so `externalModelId` is the id itself.
  claude('claude-fable-5-1', 'Claude Fable 5.1', { input: 10, output: 50 }),
  claude('claude-opus-5-5', 'Claude Opus 5.5', { input: 4, output: 20 }),
  claude('claude-sonnet-5-5', 'Claude Sonnet 5.5', { input: 2, output: 10 }),
  {
    ...claude('claude-haiku-5-5', 'Claude Haiku 5.5', { input: 0.1, output: 0.5 }),
    longPrompt: { aboveInputTokens: 100_000, inputCostPerMTok: 0.5, outputCostPerMTok: 2.5 },
  },
  // Legacy: still served, superseded by the line above.
  claude('claude-opus-5', 'Claude Opus 5', { input: 5, output: 25 }),
  claude('claude-sonnet-5', 'Claude Sonnet 5', { input: 2, output: 10 }),
  {
    // Retires no sooner than 2026-10-15; alias it to claude-haiku-5-5 before then.
    ...claude('claude-haiku-4-5', 'Claude Haiku 4.5', { input: 1, output: 5 }),
    externalModelId: 'claude-haiku-4-5-20251001',
    contextWindow: 200_000,
    maxOutputTokens: 64_000,
  },

  // ── OpenAI ──────────────────────────────────────────────────────────────
  {
    id: 'gpt-5',
    provider: 'openai',
    externalModelId: 'gpt-5',
    deployableOn: ['openai', 'azure'],
    displayName: 'GPT-5',
    capabilities: FULL,
    contextWindow: 400_000,
    maxOutputTokens: 128_000,
    inputCostPerMTok: 1.25,
    outputCostPerMTok: 10,
  },
  {
    id: 'gpt-5-mini',
    provider: 'openai',
    externalModelId: 'gpt-5-mini',
    deployableOn: ['openai', 'azure'],
    displayName: 'GPT-5 mini',
    capabilities: FULL,
    contextWindow: 400_000,
    maxOutputTokens: 128_000,
    inputCostPerMTok: 0.25,
    outputCostPerMTok: 2,
  },

  // ── Google ──────────────────────────────────────────────────────────────
  {
    id: 'gemini-3-pro',
    provider: 'google',
    externalModelId: 'gemini-3-pro-preview',
    displayName: 'Gemini 3 Pro',
    capabilities: FULL,
    contextWindow: 1_000_000,
    maxOutputTokens: 64_000,
    inputCostPerMTok: 1.25,
    outputCostPerMTok: 10,
  },

  // ── TypeSafe ────────────────────────────────────────────────────────────
  //
  // A decision model, not a chat model: it answers typed questions with
  // probabilities and confidence, and only that. Output tokens are free;
  // the window is 32K of state plus the longest question.
  {
    id: 'jev',
    provider: 'typesafe',
    externalModelId: 'jev-latest',
    displayName: 'Jev',
    capabilities: { tools: false, images: false, reasoning: false, system: false, structuredOnly: true, structuredOutput: true },
    contextWindow: 64_000,
    maxOutputTokens: 1_024,
    inputCostPerMTok: 0.04,
    outputCostPerMTok: 0,
  },

  // ── Synthetic ───────────────────────────────────────────────────────────
  //
  // A first-class provider kind, not a test double hidden in `test/`, and the
  // distinction is the whole point: these go through the real harness, the
  // real stream writer, the real rate limiter and the real retries, so what
  // they prove is a property of junction rather than of a mock.
  //
  // Zero cost per token, so a load run does not pollute the ledger's money
  // columns, and `synthetic = true` so `GET /v1/usage` can exclude them.
  {
    id: 'synthetic-fast',
    provider: 'synthetic',
    externalModelId: 'synthetic-fast',
    displayName: 'Synthetic (fast)',
    capabilities: FULL,
    contextWindow: 1_000_000,
    maxOutputTokens: 64_000,
    inputCostPerMTok: 0,
    outputCostPerMTok: 0,
    synthetic: true,
  },
  {
    id: 'synthetic-slow',
    provider: 'synthetic',
    externalModelId: 'synthetic-slow',
    displayName: 'Synthetic (slow)',
    capabilities: FULL,
    contextWindow: 1_000_000,
    maxOutputTokens: 64_000,
    inputCostPerMTok: 0,
    outputCostPerMTok: 0,
    synthetic: true,
  },
  {
    id: 'synthetic-toolcaller',
    provider: 'synthetic',
    externalModelId: 'synthetic-toolcaller',
    displayName: 'Synthetic (tool caller)',
    capabilities: FULL,
    contextWindow: 1_000_000,
    maxOutputTokens: 64_000,
    inputCostPerMTok: 0,
    outputCostPerMTok: 0,
    synthetic: true,
  },
  {
    id: 'synthetic-flaky',
    provider: 'synthetic',
    externalModelId: 'synthetic-flaky',
    displayName: 'Synthetic (flaky)',
    capabilities: TEXT_ONLY,
    contextWindow: 1_000_000,
    maxOutputTokens: 64_000,
    inputCostPerMTok: 0,
    outputCostPerMTok: 0,
    synthetic: true,
  },
];

const BY_ID = new Map(SUPPORTED_MODELS.map((model) => [model.id, model]));

export function supportedModel(id: string): SupportedModel | null {
  return BY_ID.get(id) ?? null;
}

/** The providers a model deployment of `model` may run on. Any model may be the caller's to call. */
export function deployableOn(model: SupportedModel): Provider[] {
  return [...(model.deployableOn ?? [model.provider]), 'caller'];
}

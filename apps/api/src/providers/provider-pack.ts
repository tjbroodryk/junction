import type { LanguageModelV4, LanguageModelV4CallOptions } from '@ai-sdk/provider';
import type { BedrockAuth, ModelInfo, Provider } from '@junction/shared/v1';
import type { ModelMessage } from 'ai';

/**
 * A resolved credential: the key, plus wherever it points.
 *
 * Handed to a pack rather than fetched by one, because deciding *which* credential
 * to use is a tenancy question (`CredentialLookup`) and building a client is a
 * provider question, and putting both in one class is how BYOK stops being
 * auditable.
 */
export interface ResolvedCredential {
  provider: Provider;
  apiKey: string;
  baseUrl?: string | null;
  azureResource?: string | null;
  apiVersion?: string | null;
  headers?: Record<string, string>;
  /** Bedrock: the region, and whose AWS identity. `apiKey` is then the secret access key or a Bedrock API key, or empty. */
  aws?: BedrockAuth | null;
  /** `tenant` or `platform`. Recorded on the step; billing turns on it. */
  source: 'tenant' | 'platform';
  /**
   * Set when the key came from a credential lookup: whether this call found
   * it kept from an earlier answer, and how to drop it. A provider refusing
   * a kept key has the call ask again; refusing a fresh one is final.
   */
  callback?: { cached: boolean; forget: () => void };
}

/**
 * Everything a step wants to ask a model for, before a pack has had its say.
 *
 * Deliberately the SDK's own `CallOptions` minus the prompt: the prompt is
 * built once and is large, and a pack's job is to adjust the *settings* around
 * it rather than to rewrite it. The rare part-level quirk goes in `prompt`.
 */
export type CallSettings = Omit<LanguageModelV4CallOptions, 'prompt'>;

/**
 * One provider's quirks, in one file.
 *
 * The shape is deliberately small — build a model, adjust the settings, and
 * say what a verification call looks like — because the interesting content of
 * every pack is the *comments*: each one records a provider behaviour that
 * cost somebody an afternoon, and the comment is the reason the line cannot be
 * tidied away by the next person.
 *
 * Adding a provider is a file and a line in `PACKS`.
 */
export interface ProviderPack {
  readonly kind: Provider;

  /** Builds the SDK model for one call. */
  create(credential: ResolvedCredential, model: ModelInfo): LanguageModelV4;

  /**
   * The provider's own corrections to what a caller asked for.
   *
   * Returns a *new* settings object; a pack must not mutate the input, because
   * routing can change the model between a plugin's decision and the call, and
   * two packs seeing each other's edits would be a bug that only appears when
   * a step is escalated.
   */
  callSettings(base: CallSettings, model: ModelInfo): CallSettings;

  /**
   * The provider's corrections to the history it is about to be sent, for the
   * few quirks that live on message parts rather than the call. Same rule as
   * `callSettings`: return new messages, never edit these.
   */
  prompt?(messages: ModelMessage[]): ModelMessage[];

  /**
   * Proves a credential works, cheaply, before its row commits.
   *
   * A key that does not work must never become a row that claims it does —
   * which is the whole reason this is on the pack rather than inferred from a
   * failed step three days later.
   */
  verify(credential: ResolvedCredential): Promise<void>;
}

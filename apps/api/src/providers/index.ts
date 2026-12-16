import type { Provider } from '@junction/shared/v1';
import { anthropicPack } from './anthropic.pack.js';
import { azurePack } from './azure.pack.js';
import { bedrockPack } from './bedrock.pack.js';
import { callerPack } from './caller.pack.js';
import { googlePack } from './google.pack.js';
import { openaiCompatiblePack } from './openai-compatible.pack.js';
import { openaiPack } from './openai.pack.js';
import type { ProviderPack } from './provider-pack.js';
import { syntheticPack } from './synthetic.pack.js';
import { typesafePack } from './typesafe.pack.js';

/**
 * Every provider this install can speak to.
 *
 * A `Record<Provider, ProviderPack>` rather than an array, so a provider added
 * to the wire contract's `PROVIDERS` and not implemented here **fails to
 * compile**. That is the same trick the plugin registry uses, and it is worth
 * more than a runtime check: the failure lands on the person adding the
 * provider rather than on the first caller who selects it.
 */
export const PACKS: Record<Provider, ProviderPack> = {
  anthropic: anthropicPack,
  openai: openaiPack,
  google: googlePack,
  azure: azurePack,
  openai_compatible: openaiCompatiblePack,
  typesafe: typesafePack,
  bedrock: bedrockPack,
  synthetic: syntheticPack,
  caller: callerPack,
};

export function packFor(provider: Provider): ProviderPack {
  return PACKS[provider];
}

export type { CallSettings, ProviderPack, ResolvedCredential } from './provider-pack.js';
export type { SyntheticScript } from './synthetic.pack.js';

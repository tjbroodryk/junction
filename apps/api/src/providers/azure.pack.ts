import { createAzure } from '@ai-sdk/azure';
import { replayInline } from './openai.pack.js';
import type { CallSettings, ProviderPack, ResolvedCredential } from './provider-pack.js';

/** Reasoning models on Foundry, which alone keep an output cap. */
const REASONING = ['o1', 'o3', 'o4', 'gpt-5'];

export const azurePack: ProviderPack = {
  kind: 'azure',

  create(credential, model) {
    if (!credential.azureResource) {
      // A key with no resource names no endpoint. Refusing here beats a
      // fetch to `https://undefined.openai.azure.com`, which is a DNS error
      // three layers away from the missing configuration.
      throw new Error('An Azure credential needs `azureResource` — there is no endpoint without it.');
    }

    const azure = createAzure({
      apiKey: credential.apiKey,
      resourceName: credential.azureResource,
      ...(credential.apiVersion ? { apiVersion: credential.apiVersion } : {}),
      ...(credential.baseUrl ? { baseURL: credential.baseUrl } : {}),
      ...(credential.headers ? { headers: credential.headers } : {}),
    });

    /*
     * `chat()`, not the default `languageModel()`.
     *
     * Foundry hosts models from several vendors, and the non-OpenAI ones do
     * not implement the Responses API — which is what the default resolves to.
     * The failure is a 404 on a deployment that demonstrably exists, which
     * sends people checking their resource name for an hour.
     */
    return azure.chat(model.externalModelId);
  },

  callSettings(base, model) {
    const settings: CallSettings = { ...base };

    if (!REASONING.some((prefix) => model.externalModelId.startsWith(prefix))) {
      // Non-reasoning deployments on Foundry reject the field entirely rather
      // than clamping it, so it is dropped rather than lowered.
      delete settings.maxOutputTokens;
    }

    return settings;
  },

  /*
   * Chat Completions never sends item ids, but a conversation routed here
   * from OpenAI carries them, and a deployment moved to Responses would
   * replay them as references. See `replayInline`.
   */
  prompt: replayInline,

  async verify(credential: ResolvedCredential) {
    if (!credential.azureResource) throw new Error('An Azure credential needs `azureResource`.');

    const version = credential.apiVersion ?? '2024-10-01-preview';
    const base =
      credential.baseUrl ?? `https://${credential.azureResource}.openai.azure.com/openai`;

    const response = await fetch(`${base}/deployments?api-version=${version}`, {
      headers: { 'api-key': credential.apiKey, ...credential.headers },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`Azure rejected the key (${response.status})`);
  },
};

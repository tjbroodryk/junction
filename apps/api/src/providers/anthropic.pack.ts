import { createAnthropic } from '@ai-sdk/anthropic';
import type { CallSettings, ProviderPack, ResolvedCredential } from './provider-pack.js';

/**
 * Models that reject sampling parameters outright.
 *
 * Sending `temperature` and `topP` together to these is a 400 and an empty
 * stream — which reads downstream as "the model returned nothing" and sends
 * somebody looking in entirely the wrong place. The rule is stated as a
 * prefix list rather than exact ids because the family keeps growing and the
 * behaviour is the family's, not the snapshot's.
 */
const REJECTS_SAMPLING = ['claude-opus-4-7', 'claude-opus-5', 'claude-sonnet-5', 'claude-fable-5', 'claude-haiku-5'];

/** Drops `temperature` and `topP` for the models that 400 on them. Bedrock hosts the same models and shares the rule. */
export function withoutRejectedSampling(settings: CallSettings, modelId: string): CallSettings {
  if (!REJECTS_SAMPLING.some((prefix) => modelId.startsWith(prefix))) return settings;
  // Both, always, and never one of them. Sending either alone is also a
  // 400 on these models, so there is no "keep temperature" middle ground.
  const { temperature: _temperature, topP: _topP, ...rest } = settings;
  return rest;
}

export const anthropicPack: ProviderPack = {
  kind: 'anthropic',

  create(credential, model) {
    const anthropic = createAnthropic({
      apiKey: credential.apiKey,
      ...(credential.baseUrl ? { baseURL: credential.baseUrl } : {}),
      ...(credential.headers ? { headers: credential.headers } : {}),
    });
    return anthropic(model.externalModelId);
  },

  callSettings(base, model) {
    const settings = withoutRejectedSampling({ ...base }, model.externalModelId);

    /*
     * Cache control is deliberately NOT set here.
     *
     * The blunt thing — a global `{ type: 'ephemeral' }` — is what most
     * integrations do, and it wastes most of the benefit: a breakpoint in the
     * wrong place invalidates on every turn and you pay the write cost
     * forever without ever getting a read. Placement is a decision about the
     * *conversation*, not about the provider, so it belongs to the
     * `PromptCache` plugin, which can see the last stable turn boundary.
     */

    return settings;
  },

  async verify(credential: ResolvedCredential) {
    // A models list rather than a one-token completion: it is free, it is
    // fast, and it fails the same way an invalid key fails on a real call.
    const response = await fetch(`${credential.baseUrl ?? 'https://api.anthropic.com'}/v1/models`, {
      headers: {
        'x-api-key': credential.apiKey,
        'anthropic-version': credential.apiVersion ?? '2023-06-01',
        ...credential.headers,
      },
      signal: AbortSignal.timeout(10_000),
    });

    if (!response.ok) {
      throw new Error(`Anthropic rejected the key (${response.status})`);
    }
  },
};

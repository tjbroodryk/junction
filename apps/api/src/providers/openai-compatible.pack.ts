import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import type { ProviderPack, ResolvedCredential } from './provider-pack.js';

/**
 * Anything that speaks OpenAI's Chat Completions: a gateway, a self-hosted
 * server, a vendor with a compatibility shim.
 *
 * The escape hatch that means adding a provider is not always a code change.
 * It is deliberately the *least* clever pack here — `chat()` only, tools and
 * schemas encoded OpenAI's way, no quirk corrections — because the one thing
 * that is knowable about an arbitrary compatible endpoint is that it claims to
 * behave like OpenAI, and inventing corrections on top of a claim we cannot
 * verify would break more than it fixed.
 */
export const openaiCompatiblePack: ProviderPack = {
  kind: 'openai_compatible',

  create(credential, model) {
    if (!credential.baseUrl) {
      throw new Error(
        'An OpenAI-compatible credential needs `baseUrl` — there is no default endpoint.',
      );
    }

    const compatible = createOpenAICompatible({
      name: 'openai-compatible',
      apiKey: credential.apiKey,
      baseURL: credential.baseUrl,
      ...(credential.headers ? { headers: credential.headers } : {}),
    });

    return compatible.chatModel(model.externalModelId);
  },

  callSettings(base) {
    // Passed through untouched, on purpose. See the class comment.
    return base;
  },

  async verify(credential: ResolvedCredential) {
    if (!credential.baseUrl) throw new Error('An OpenAI-compatible credential needs `baseUrl`.');

    const response = await fetch(`${credential.baseUrl}/models`, {
      headers: { authorization: `Bearer ${credential.apiKey}`, ...credential.headers },
      signal: AbortSignal.timeout(10_000),
    });

    if (!response.ok) {
      // Deliberately forgiving about *which* failure: plenty of compatible
      // servers do not implement `/models`. A 404 there says the endpoint is
      // reachable and the key was accepted, which is what we came to find out.
      if (response.status === 404) return;
      throw new Error(`The endpoint rejected the key (${response.status})`);
    }
  },
};

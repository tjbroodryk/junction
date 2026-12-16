import { createGoogleGenerativeAI } from '@ai-sdk/google';
import type { CallSettings, ProviderPack, ResolvedCredential } from './provider-pack.js';

export const googlePack: ProviderPack = {
  kind: 'google',

  create(credential, model) {
    const google = createGoogleGenerativeAI({
      apiKey: credential.apiKey,
      ...(credential.baseUrl ? { baseURL: credential.baseUrl } : {}),
      ...(credential.headers ? { headers: credential.headers } : {}),
    });
    return google(model.externalModelId);
  },

  callSettings(base) {
    const settings: CallSettings = { ...base };

    /*
     * Gemini rejects these two outright rather than ignoring them.
     *
     * `undefined` rather than a delete would also work; the delete is chosen
     * so that the serialised request simply has no such key, which is what
     * the provider's own examples look like.
     */
    delete settings.frequencyPenalty;
    delete settings.presencePenalty;

    /*
     * `thoughtSignature` has to survive the round trip, under both names.
     *
     * Gemini 3 returns an opaque signature with a reasoning block and requires
     * it back verbatim on the following turn; without it the call fails with
     * "Function call is missing a thought_signature". The awkward part is that
     * the same value is read from `google` by the Gemini API and from `vertex`
     * by Vertex AI, and a tenant can move between the two without telling us —
     * so it is mirrored into both namespaces rather than guessed at.
     *
     * This is only possible at all because messages are stored **verbatim**:
     * a normalised message table would have thrown the signature away as an
     * unrecognised field long before it got here.
     */
    mirrorThoughtSignature(settings);

    return settings;
  },

  async verify(credential: ResolvedCredential) {
    const base = credential.baseUrl ?? 'https://generativelanguage.googleapis.com/v1beta';
    const response = await fetch(`${base}/models?key=${encodeURIComponent(credential.apiKey)}`, {
      headers: { ...credential.headers },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`Google rejected the key (${response.status})`);
  },
};

function mirrorThoughtSignature(settings: CallSettings): void {
  const options = settings.providerOptions;
  if (!options) return;

  const google = options.google;
  const vertex = options.vertex;

  // Both spellings, because the two surfaces have never agreed on one and a
  // caller's stored metadata may carry either.
  const signature =
    google?.thoughtSignature ??
    google?.thought_signature ??
    vertex?.thoughtSignature ??
    vertex?.thought_signature;

  // Only a string is worth mirroring. Anything else is a caller's own key
  // colliding with the name, and copying it into a second namespace would be
  // us corrupting their data on the way past.
  if (typeof signature !== 'string') return;

  settings.providerOptions = {
    ...options,
    google: { ...(google ?? {}), thoughtSignature: signature, thought_signature: signature },
    vertex: { ...(vertex ?? {}), thoughtSignature: signature, thought_signature: signature },
  };
}

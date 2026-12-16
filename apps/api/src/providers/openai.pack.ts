import { createOpenAI } from '@ai-sdk/openai';
import type { ModelMessage } from 'ai';
import type { CallSettings, ProviderPack, ResolvedCredential } from './provider-pack.js';

/** The GPT-5 family forces `temperature: 1` and refuses anything else. */
const FORCES_TEMPERATURE_ONE = ['gpt-5'];

/** Reasoning models move the output cap and drop sampling entirely. */
const REASONING = ['o1', 'o3', 'o4', 'gpt-5'];

export const openaiPack: ProviderPack = {
  kind: 'openai',

  create(credential, model) {
    const openai = createOpenAI({
      apiKey: credential.apiKey,
      ...(credential.baseUrl ? { baseURL: credential.baseUrl } : {}),
      ...(credential.headers ? { headers: credential.headers } : {}),
    });
    return openai(model.externalModelId);
  },

  callSettings(base, model) {
    const settings: CallSettings = { ...base };
    const id = model.externalModelId;

    if (REASONING.some((prefix) => id.startsWith(prefix))) {
      /*
       * A reasoning model reads its output cap from a different field.
       * Leaving `maxOutputTokens` set is not merely ignored — it is rejected —
       * so it has to move rather than be duplicated.
       */
      if (settings.maxOutputTokens !== undefined) {
        settings.providerOptions = {
          ...settings.providerOptions,
          openai: {
            ...(settings.providerOptions?.openai ?? {}),
            max_completion_tokens: settings.maxOutputTokens,
          },
        };
        delete settings.maxOutputTokens;
      }
      delete settings.topP;
    }

    if (FORCES_TEMPERATURE_ONE.some((prefix) => id.startsWith(prefix))) {
      // Not "clamped to 1" — refused unless it is exactly 1, so the honest
      // thing is to stop sending it rather than to send a value we invented.
      delete settings.temperature;
    }

    return settings;
  },

  prompt: replayInline,

  async verify(credential: ResolvedCredential) {
    const response = await fetch(`${credential.baseUrl ?? 'https://api.openai.com/v1'}/models`, {
      headers: { authorization: `Bearer ${credential.apiKey}`, ...credential.headers },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`OpenAI rejected the key (${response.status})`);
  },
};

/** Where the SDK's Responses client keeps item ids: `openai`, or `azure` for a Foundry deployment served over Responses. */
const ITEM_ID_KEYS = ['openai', 'azure'];

/**
 * Sends the history inline rather than as references to stored Responses items.
 *
 * Every text, tool-call and reasoning part the Responses API returns carries an
 * `itemId`, and the transcript keeps it. On replay the SDK turns a part with an
 * id into an `item_reference`, which leans on server-side state the
 * conversation does not own: the items belong to one OpenAI org and expire,
 * and a `msg_`/`fc_` item is refused without the `rs_` item that preceded it
 * ("was provided without its required 'reasoning' item"). Credentials and
 * models change between steps of one conversation here (BYOK, routing), so any
 * of those can break. Each one is a 400 that names nothing a caller could act on.
 *
 * Without the id, text and tool calls go inline. A reasoning part has nothing
 * inline to send (we never ask for encrypted reasoning), and a reasoning
 * reference with its message sent inline is its own 400, so it is dropped.
 */
export function replayInline(messages: ModelMessage[]): ModelMessage[] {
  return messages.map((message) => {
    if (typeof message.content === 'string') return message;
    const content = (message.content as Part[]).filter((part) => part.type !== 'reasoning').map(withoutItemId);
    return { ...message, content } as ModelMessage;
  });
}

type Part = { type: string; providerOptions?: Record<string, Record<string, unknown>> };

function withoutItemId(part: Part): Part {
  const options = part.providerOptions;
  if (!options || !ITEM_ID_KEYS.some((key) => options[key] && 'itemId' in options[key])) return part;
  const cleaned = Object.fromEntries(
    Object.entries(options).map(([key, bag]) => {
      if (!ITEM_ID_KEYS.includes(key) || !bag) return [key, bag];
      const { itemId: _itemId, ...rest } = bag;
      return [key, rest];
    }),
  );
  return { ...part, providerOptions: cleaned };
}

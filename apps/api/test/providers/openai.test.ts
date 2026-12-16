import { describe, expect, test } from 'bun:test';
import { createAzure } from '@ai-sdk/azure';
import { createOpenAI } from '@ai-sdk/openai';
import { type LanguageModel, type ModelMessage, type UIMessage, convertToModelMessages, generateText } from 'ai';
import { azurePack } from '../../src/providers/azure.pack.js';
import { openaiPack } from '../../src/providers/openai.pack.js';

/** The Responses endpoint, recording the `input` it was sent. */
function stubResponses() {
  const inputs: unknown[][] = [];
  const fetch = (async (_url: string, init: RequestInit) => {
    inputs.push(JSON.parse(String(init.body)).input);
    return Response.json({
      id: 'resp_2',
      created_at: 0,
      model: 'gpt-5',
      output: [{ type: 'message', id: 'msg_2', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'again', annotations: [] }] }],
      usage: { input_tokens: 1, output_tokens: 1 },
    });
  }) as unknown as typeof globalThis.fetch;
  return { fetch, inputs };
}

/** A first turn as the transcript stores it: each part with the item id the stream gave it. */
const history = (key: 'openai' | 'azure'): UIMessage[] => [
  { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi' }] },
  {
    id: 'a1',
    role: 'assistant',
    parts: [
      { type: 'reasoning', text: '', providerMetadata: { [key]: { itemId: 'rs_1' } } },
      { type: 'dynamic-tool', toolName: 'lookup', toolCallId: 'call_1', state: 'output-available', input: {}, output: 'found', callProviderMetadata: { [key]: { itemId: 'fc_1' } } },
      { type: 'text', text: 'hello', providerMetadata: { [key]: { itemId: 'msg_1' } } },
    ],
  },
  { id: 'u2', role: 'user', parts: [{ type: 'text', text: 'and again' }] },
];

async function send(model: LanguageModel, messages: ModelMessage[]) {
  await generateText({ model, messages });
}

const references = (input: unknown[]) => input.filter((item) => (item as { type?: string }).type === 'item_reference');

describe('Responses item ids on replay', () => {
  test('left alone, the SDK replays a stored turn as references to items the conversation does not own', async () => {
    const { fetch, inputs } = stubResponses();
    await send(createOpenAI({ apiKey: 'k', fetch })('gpt-5'), await convertToModelMessages(history('openai')));
    expect(references(inputs[0]!).length).toBeGreaterThan(0);
  });

  test('the openai pack sends the turn inline, without the reasoning it cannot send inline', async () => {
    const { fetch, inputs } = stubResponses();
    await send(createOpenAI({ apiKey: 'k', fetch })('gpt-5'), openaiPack.prompt!(await convertToModelMessages(history('openai'))));
    const input = inputs[0]!;
    expect(references(input)).toEqual([]);
    expect(input).toContainEqual(expect.objectContaining({ type: 'function_call', call_id: 'call_1' }));
    expect(input).toContainEqual(expect.objectContaining({ role: 'assistant', content: 'hello' }));
    expect(input.some((item) => (item as { type?: string }).type === 'reasoning')).toBe(false);
  });

  test('so does the azure pack, for ids stored under `azure`', async () => {
    const { fetch, inputs } = stubResponses();
    const azure = createAzure({ apiKey: 'k', resourceName: 'r', fetch });
    await send(azure.responses('gpt-5'), azurePack.prompt!(await convertToModelMessages(history('azure'))));
    expect(references(inputs[0]!)).toEqual([]);
    expect(inputs[0]!).toContainEqual({ role: 'assistant', content: [{ type: 'output_text', text: 'hello' }] });
  });

  test('other provider options on a part survive', () => {
    const [message] = openaiPack.prompt!([
      { role: 'assistant', content: [{ type: 'text', text: 'x', providerOptions: { openai: { itemId: 'msg_1', phase: 'final' }, anthropic: { cacheControl: { type: 'ephemeral' } } } }] },
    ]);
    expect(message!.content).toEqual([{ type: 'text', text: 'x', providerOptions: { openai: { phase: 'final' }, anthropic: { cacheControl: { type: 'ephemeral' } } } }]);
  });
});

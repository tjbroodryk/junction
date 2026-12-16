import { afterEach, describe, expect, test } from 'bun:test';
import { APICallError, type LanguageModelV4CallOptions } from '@ai-sdk/provider';
import { generateText, jsonSchema, Output } from 'ai';
import { questionsFor, stateOf, typesafePack } from '../../src/providers/typesafe.pack.js';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** TypeSafe's endpoint as its API reference describes it, recording what it was sent. */
function stubTypeSafe(answers: Record<string, unknown>, status = 200) {
  const sent: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    sent.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) });
    if (status !== 200) return new Response('{"error":"slow down"}', { status });
    return Response.json({ model: 'jev-1.13.0', answers, usage: { input_tokens: 296, output_tokens: 20 } });
  }) as unknown as typeof fetch;
  return sent;
}

const model = () =>
  typesafePack.create(
    { provider: 'typesafe', apiKey: 'ts-key', source: 'tenant' },
    {
      id: 'jev',
      owner: 'platform',
      provider: 'typesafe',
      externalModelId: 'jev-latest',
      displayName: 'Jev',
      capabilities: { tools: false, images: false, reasoning: false, system: false, structuredOnly: true },
      contextWindow: 64_000,
      maxOutputTokens: 1_024,
      inputCostPerMTok: 0.04,
      outputCostPerMTok: 0,
      credential: null,
      synthetic: false,
      deprecated: false,
    },
  );

describe('the TypeSafe provider', () => {
  test('a schema becomes questions: a boolean is a noul, an enum a choice, an x-typesafe property is asked as written', () => {
    const { questions, readings } = questionsFor({
      type: 'object',
      properties: {
        urgent: { type: 'boolean', description: 'Does this convey urgency?' },
        urgency: { type: 'number', minimum: 0, maximum: 1, description: 'Does this convey urgency?' },
        team: { type: 'string', enum: ['billing', 'technical'], description: 'Which team should handle this?' },
        tone: { oneOf: [{ const: 'calm', description: 'No distress' }, { const: 'angry', description: 'Shouting' }], description: 'How do they sound?' },
        frustration: { type: 'object', 'x-typesafe': { type: 'score', instructions: 'How frustrated?', criteria: ['Calm', 'Very angry'] } },
      },
    });
    expect(questions).toEqual({
      urgent: { type: 'noul', instructions: 'Does this convey urgency?' },
      urgency: { type: 'noul', instructions: 'Does this convey urgency?' },
      team: { type: 'choice', instructions: 'Which team should handle this?', criteria: { billing: null, technical: null } },
      tone: { type: 'choice', instructions: 'How do they sound?', criteria: { calm: 'No distress', angry: 'Shouting' } },
      frustration: { type: 'score', instructions: 'How frustrated?', criteria: ['Calm', 'Very angry'] },
    });
    expect(readings).toEqual({ urgent: 'boolean', urgency: 'probability', team: 'choice', tone: 'choice', frustration: 'raw' });
    expect(() => questionsFor({ type: 'object', properties: { note: { type: 'string', description: 'Write a note' } } })).toThrow('not a question TypeSafe can answer');
    expect(() => questionsFor({ type: 'object', properties: { urgent: { type: 'boolean' } } })).toThrow('needs a description');
  });

  test('a lone user message is the state; anything more is the conversation', () => {
    expect(stateOf([{ role: 'user', content: [{ type: 'text', text: 'Help!' }] }])).toBe('Help!');
    expect(stateOf([{ role: 'system', content: 'Support desk.' }, { role: 'user', content: [{ type: 'text', text: 'Help!' }] }])).toEqual({
      instructions: 'Support desk.',
      conversation: [{ role: 'user', text: 'Help!' }],
    });
  });

  test('through the AI SDK, the answers come back as the structured output the schema describes', async () => {
    const sent = stubTypeSafe({
      urgent: { type: 'noul', noul: 0.95 },
      team: { type: 'choice', choice: 'billing', probabilities: { billing: 0.88, technical: 0.12 }, confidence: 0.81 },
    });
    const { output, usage } = await generateText({
      model: model(),
      prompt: 'Help! My payouts have been failing for 3 days.',
      output: Output.object({
        schema: jsonSchema<{ urgent: boolean; team: string }>({
          type: 'object',
          properties: {
            urgent: { type: 'boolean', description: 'Does this convey urgency?' },
            team: { type: 'string', enum: ['billing', 'technical'], description: 'Which team should handle this?' },
          },
          required: ['urgent', 'team'],
        }),
      }),
    });
    expect(output).toEqual({ urgent: true, team: 'billing' });
    expect(usage.inputTokens).toBe(296);
    expect(sent[0]?.url).toBe('https://api.typesafe.ai/v1/systemone');
    expect(sent[0]?.headers.authorization).toBe('Bearer ts-key');
    expect(sent[0]?.body).toMatchObject({ model: 'jev-latest', state: 'Help! My payouts have been failing for 3 days.', questions: { urgent: { type: 'noul' }, team: { type: 'choice' } } });
  });

  test('a 429 or a 529 is a retryable call error with its status', async () => {
    stubTypeSafe({}, 529);
    const call = Promise.resolve(model()).then((built) => built.doGenerate({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'x' }] }],
      responseFormat: { type: 'json', schema: { type: 'object', properties: { ok: { type: 'boolean', description: 'ok?' } } } },
    } as LanguageModelV4CallOptions));
    const error = await call.catch((caught: unknown) => caught);
    expect(APICallError.isInstance(error)).toBe(true);
    expect(error).toMatchObject({ statusCode: 529, isRetryable: true });
  });
});

import {
  APICallError,
  type LanguageModelV4,
  type LanguageModelV4CallOptions,
  type LanguageModelV4Prompt,
  type LanguageModelV4StreamPart,
} from '@ai-sdk/provider';
import type { CallSettings, ProviderPack, ResolvedCredential } from './provider-pack.js';

const BASE_URL = 'https://api.typesafe.ai/v1';

/** A question as TypeSafe's System One API takes it. */
interface Question {
  type: 'noul' | 'choice' | 'score';
  instructions: unknown;
  criteria?: unknown;
}

/** How a property of the output schema is answered from its question's answer. */
type Reading = 'raw' | 'boolean' | 'probability' | 'choice';

/**
 * TypeSafe's System One models (Jev): typed decisions rather than text.
 *
 * A call sends a `state` and a map of typed questions, and gets one typed
 * answer per question back (docs.typesafe.ai/api). Junction asks for
 * structured output with a JSON Schema, so each top-level property of the
 * schema is one question, named by the property:
 *
 * - `x-typesafe: { type, instructions, criteria }` on a property asks that
 *   question as written, and the property is the whole answer, probabilities
 *   and confidence included. The SDK's `typesafe` helpers write these.
 * - Otherwise the schema says what it can: a `boolean` is a yes/no (`noul`,
 *   true from 0.5), a `number` from 0 to 1 is the yes probability, and a
 *   string `enum` (or `oneOf` of `const`s with descriptions) is a `choice`.
 *   The property's `description` is the question.
 *
 * The answer comes back in one piece: it is emitted as a single text part
 * holding the JSON, which the structured-output path then parses and checks
 * against the schema like any other model's.
 */
class TypeSafeModel implements LanguageModelV4 {
  readonly specificationVersion = 'v4' as const;
  readonly provider = 'typesafe';
  readonly supportedUrls = {};

  constructor(
    readonly modelId: string,
    private readonly credential: ResolvedCredential,
  ) {}

  async doGenerate(options: LanguageModelV4CallOptions) {
    const { text, usage } = await this.evaluate(options);
    return { content: [{ type: 'text' as const, text }], finishReason: { unified: 'stop' as const, raw: 'stop' }, usage, warnings: [] };
  }

  async doStream(options: LanguageModelV4CallOptions) {
    const { text, usage } = await this.evaluate(options);
    const stream = new ReadableStream<LanguageModelV4StreamPart>({
      start(controller) {
        controller.enqueue({ type: 'stream-start', warnings: [] });
        controller.enqueue({ type: 'text-start', id: 't0' });
        controller.enqueue({ type: 'text-delta', id: 't0', delta: text });
        controller.enqueue({ type: 'text-end', id: 't0' });
        controller.enqueue({ type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage });
        controller.close();
      },
    });
    return { stream };
  }

  private async evaluate(options: LanguageModelV4CallOptions) {
    if (options.tools && options.tools.length > 0) throw new Error('A TypeSafe model takes no tools.');
    const schema = options.responseFormat?.type === 'json' ? (options.responseFormat.schema as JsonSchema | undefined) : undefined;
    if (!schema) throw new Error('A TypeSafe model answers only with structured output: ask for an output schema.');
    const { questions, readings } = questionsFor(schema);

    const url = `${(this.credential.baseUrl ?? BASE_URL).replace(/\/+$/, '')}/systemone`;
    const body = { state: stateOf(options.prompt), model: this.modelId, questions };
    const response = await fetch(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${this.credential.apiKey}`, 'content-type': 'application/json', ...this.credential.headers },
      body: JSON.stringify(body),
      signal: options.abortSignal,
    });
    const raw = await response.text();
    if (!response.ok) {
      throw new APICallError({
        message: `TypeSafe answered ${response.status}: ${raw.slice(0, 300)}`,
        url,
        requestBodyValues: body,
        statusCode: response.status,
        responseBody: raw,
        // 529 is TypeSafe's "overloaded".
        isRetryable: response.status === 429 || response.status === 529 || response.status >= 500,
      });
    }
    const parsed = JSON.parse(raw) as { answers: Record<string, Record<string, unknown>>; usage?: { input_tokens?: number; output_tokens?: number } };

    const output: Record<string, unknown> = {};
    for (const [name, reading] of Object.entries(readings)) {
      const answer = parsed.answers?.[name];
      if (!answer) throw new Error(`TypeSafe returned no answer for "${name}".`);
      output[name] = read(answer, reading);
    }
    const input = parsed.usage?.input_tokens ?? 0;
    const out = parsed.usage?.output_tokens ?? 0;
    return {
      text: JSON.stringify(output),
      usage: {
        inputTokens: { total: input, noCache: input, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: out, text: out, reasoning: 0 },
      },
    };
  }
}

interface JsonSchema {
  type?: string | string[];
  description?: string;
  properties?: Record<string, JsonSchema>;
  enum?: unknown[];
  oneOf?: JsonSchema[];
  anyOf?: JsonSchema[];
  const?: unknown;
  minimum?: number;
  maximum?: number;
  'x-typesafe'?: Question;
}

/** One question per top-level property of the output schema. */
export function questionsFor(schema: JsonSchema): { questions: Record<string, Question>; readings: Record<string, Reading> } {
  if (!schema.properties || Object.keys(schema.properties).length === 0) {
    throw new Error('A TypeSafe model needs an object output schema: each property is one question.');
  }
  const questions: Record<string, Question> = {};
  const readings: Record<string, Reading> = {};
  for (const [name, property] of Object.entries(schema.properties)) {
    const declared = property['x-typesafe'];
    if (declared) {
      questions[name] = declared;
      readings[name] = 'raw';
      continue;
    }
    const instructions = property.description;
    if (!instructions) throw new Error(`Output property "${name}" needs a description: it is the question TypeSafe is asked.`);
    const options = optionsOf(property);
    if (property.type === 'boolean') {
      questions[name] = { type: 'noul', instructions };
      readings[name] = 'boolean';
    } else if (property.type === 'number' && property.minimum === 0 && property.maximum === 1) {
      questions[name] = { type: 'noul', instructions };
      readings[name] = 'probability';
    } else if (options) {
      questions[name] = { type: 'choice', instructions, criteria: options };
      readings[name] = 'choice';
    } else {
      throw new Error(
        `Output property "${name}" is not a question TypeSafe can answer: make it a boolean, a number from 0 to 1, or a string enum, or describe it with the SDK's typesafe helpers.`,
      );
    }
  }
  return { questions, readings };
}

/** A string enum's options, with descriptions when the schema gives them (`oneOf` of `const`s). */
function optionsOf(property: JsonSchema): Record<string, string | null> | null {
  if (Array.isArray(property.enum) && property.enum.every((value) => typeof value === 'string')) {
    return Object.fromEntries((property.enum as string[]).map((value) => [value, null]));
  }
  const branches = property.oneOf ?? property.anyOf;
  if (branches && branches.length > 0 && branches.every((branch) => typeof branch.const === 'string')) {
    return Object.fromEntries(branches.map((branch) => [branch.const as string, branch.description ?? null]));
  }
  return null;
}

function read(answer: Record<string, unknown>, reading: Reading): unknown {
  if (reading === 'raw') return answer;
  if (reading === 'choice') return answer.choice;
  const noul = Number(answer.noul);
  return reading === 'boolean' ? noul >= 0.5 : noul;
}

/**
 * The prompt as TypeSafe's `state`: a lone user message is its text; anything
 * more, a system prompt included, is the conversation as structured data.
 */
export function stateOf(prompt: LanguageModelV4Prompt): unknown {
  const system = prompt.filter((message) => message.role === 'system').map((message) => message.content);
  const turns = prompt
    .filter((message) => message.role !== 'system')
    .map((message) => ({
      role: message.role,
      text: (Array.isArray(message.content) ? message.content : [])
        .map((part) => (part.type === 'text' ? part.text : part.type === 'tool-result' ? JSON.stringify(part.output) : ''))
        .filter(Boolean)
        .join('\n'),
    }));
  if (system.length === 0 && turns.length === 1 && turns[0]?.role === 'user') return turns[0].text;
  return { ...(system.length > 0 ? { instructions: system.join('\n\n') } : {}), conversation: turns };
}

export const typesafePack: ProviderPack = {
  kind: 'typesafe',

  create(credential, model) {
    return new TypeSafeModel(model.externalModelId, credential);
  },

  // Sampling settings mean nothing to a model that does not sample text.
  callSettings(base): CallSettings {
    const { temperature: _t, topP: _p, maxOutputTokens: _m, ...rest } = base;
    return rest;
  },

  async verify(credential) {
    const response = await fetch(`${(credential.baseUrl ?? BASE_URL).replace(/\/+$/, '')}/models`, {
      headers: { authorization: `Bearer ${credential.apiKey}`, ...credential.headers },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`TypeSafe rejected the key (${response.status})`);
  },
};

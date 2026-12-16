import { describe, expect, test } from 'bun:test';
import type { LanguageModelV4CallOptions, LanguageModelV4StreamPart } from '@ai-sdk/provider';
import { SyntheticModel, syntheticPack } from '../../src/providers/synthetic.pack.js';
import type { SyntheticScript } from '../../src/providers/synthetic.pack.js';

function callWith(script: SyntheticScript): LanguageModelV4CallOptions {
  return {
    prompt: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    providerOptions: { synthetic: script as unknown as Record<string, never> },
  } as LanguageModelV4CallOptions;
}

async function drain(script: SyntheticScript): Promise<LanguageModelV4StreamPart[]> {
  const model = new SyntheticModel('synthetic-fast', {});
  const { stream } = await model.doStream(callWith(script));
  const parts: LanguageModelV4StreamPart[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
  }
  return parts;
}

describe('the synthetic provider', () => {
  test('one seed produces byte-identical streams', async () => {
    const script: SyntheticScript = { seed: 7, ttftMs: 0, tokensPerSecond: 0, outputTokens: 64 };

    const [first, second] = await Promise.all([drain(script), drain(script)]);

    // Byte-identical, not merely equivalent: a load report that cannot be
    // reproduced is a load report nobody can act on.
    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
    expect(first.length).toBeGreaterThan(4);
  });

  test('a different seed produces a different stream', async () => {
    const a = await drain({ seed: 1, ttftMs: 0, tokensPerSecond: 0, outputTokens: 64 });
    const b = await drain({ seed: 2, ttftMs: 0, tokensPerSecond: 0, outputTokens: 64 });
    expect(JSON.stringify(a)).not.toBe(JSON.stringify(b));
  });

  test('tool calls arrive as ordinary SDK parts and end at tool-calls', async () => {
    const parts = await drain({
      seed: 3,
      ttftMs: 0,
      tokensPerSecond: 0,
      outputTokens: 8,
      toolCalls: [{ toolName: 'read_file', input: { path: 'a.ts' } }],
    });

    // The whole compatibility claim in miniature: nothing here is a junction
    // invention, so a stock client renders it with no client library.
    expect(parts.map((p) => p.type)).toContain('tool-input-start');
    expect(parts.map((p) => p.type)).toContain('tool-call');

    const finish = parts.find((p): p is Extract<typeof p, { type: 'finish' }> => p.type === 'finish');
    expect(finish?.finishReason.unified).toBe('tool-calls');
  });

  test('failWith 429 throws a retryable-shaped provider error carrying Retry-After', async () => {
    let thrown: unknown;
    try {
      await drain({ ttftMs: 0, failWith: { status: 429, retryAfterMs: 2000 } });
    } catch (error) {
      thrown = error;
    }

    const error = thrown as { name?: string; statusCode?: number; responseHeaders?: Record<string, string> };
    expect(error.statusCode).toBe(429);
    // The classifier converts this into `ctx.sleep`, so the provider's own
    // backoff is used rather than ours.
    expect(error.responseHeaders?.['retry-after']).toBe('2');
  });

  test('an abort mid-stream is not a user cancellation', async () => {
    let thrown: unknown;
    try {
      await drain({ ttftMs: 0, tokensPerSecond: 0, outputTokens: 40, failWith: 'abort_mid_stream' });
    } catch (error) {
      thrown = error;
    }

    const error = thrown as Error;
    expect(error.name).toBe('AbortError');
    // No cause: that absence is exactly what distinguishes "the socket died"
    // from "somebody pressed stop", and getting it wrong makes cancel a no-op.
    expect(error.cause).toBeUndefined();
  });

  test('a per-turn script picks its turn from the assistant messages in the prompt', async () => {
    const script: SyntheticScript = {
      ttftMs: 0,
      tokensPerSecond: 0,
      outputTokens: 4,
      turns: [{ toolCalls: [{ toolName: 'read_file', input: { path: 'a' } }] }, { outputTokens: 8 }],
    };
    const model = new SyntheticModel('synthetic-toolcaller', {
      toolCalls: [{ toolName: 'read_file', input: { path: 'default' } }],
    });
    const run = async (assistantTurns: number) => {
      const prompt: LanguageModelV4CallOptions['prompt'] = [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }];
      for (let i = 0; i < assistantTurns; i += 1) {
        prompt.push({ role: 'assistant', content: [{ type: 'text', text: 'earlier' }] });
      }
      const { stream } = await model.doStream({ prompt, providerOptions: { synthetic: script as never } } as LanguageModelV4CallOptions);
      const parts: LanguageModelV4StreamPart[] = [];
      const reader = stream.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        parts.push(value);
      }
      return parts;
    };

    const first = await run(0);
    expect(first.some((p) => p.type === 'tool-call')).toBe(true);

    const second = await run(1);
    expect(second.some((p) => p.type === 'tool-call')).toBe(false);
    const finish = second.find((p): p is Extract<typeof p, { type: 'finish' }> => p.type === 'finish');
    expect(finish?.finishReason.unified).toBe('stop');

    // Past the end, the last turn repeats: the loop ends rather than spins.
    const third = await run(5);
    expect(third.some((p) => p.type === 'tool-call')).toBe(false);
  });

  test('failWith.times fails that many calls and then streams', async () => {
    const script: SyntheticScript = { ttftMs: 0, tokensPerSecond: 0, outputTokens: 4, seed: 99, failWith: { status: 503, times: 2 } };
    await expect(drain(script)).rejects.toMatchObject({ statusCode: 503 });
    await expect(drain(script)).rejects.toMatchObject({ statusCode: 503 });
    const parts = await drain(script);
    expect(parts.some((p) => p.type === 'text-delta')).toBe(true);
  });

  test('a literal text is streamed verbatim', async () => {
    const parts = await drain({ ttftMs: 0, tokensPerSecond: 0, text: '{"score": 4}' });
    const text = parts
      .filter((p): p is Extract<LanguageModelV4StreamPart, { type: 'text-delta' }> => p.type === 'text-delta')
      .map((p) => p.delta)
      .join('');
    expect(text).toBe('{"score": 4}');
  });

  test('a literal text is chunked by character, so no delta holds half an emoji', async () => {
    // 🔍 sits across the 16th code unit: sliced by code unit, its surrogates land in two deltas.
    const literal = `${'x'.repeat(15)}🔍 and more 🛡 after`;
    const deltas = (await drain({ ttftMs: 0, tokensPerSecond: 0, text: literal }))
      .filter((p): p is Extract<LanguageModelV4StreamPart, { type: 'text-delta' }> => p.type === 'text-delta')
      .map((p) => p.delta);
    expect(deltas.join('')).toBe(literal);
    // With the `u` flag a surrogate range matches only a lone surrogate.
    for (const delta of deltas) expect(/[\uD800-\uDFFF]/u.test(delta)).toBe(false);
  });

  test('verifying a synthetic credential costs nothing and always succeeds', async () => {
    await expect(
      syntheticPack.verify({ provider: 'synthetic', apiKey: '', source: 'platform' }),
    ).resolves.toBeUndefined();
  });
});

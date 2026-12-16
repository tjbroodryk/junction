import { describe, expect, test } from 'bun:test';
import { costMicros } from '../../src/harness/application/usage.js';
import { supportedModel } from '../../src/models/domain/supported-models.js';
import { TENANT, must, readFileTool, settled, world } from './support.js';

describe('the usage ledger', () => {
  test('every paid model call is recorded once, priced when it was made', async () => {
    const w = world([
      { toolCalls: [{ toolCallId: 'c1', toolName: 'read_file', input: { path: 'a' } }], usage: { inputTokens: 1_000, outputTokens: 100 } },
      { text: 'done', usage: { inputTokens: 2_000, outputTokens: 200 } },
    ]);
    const { run } = await w.runs.start({ tenantId: TENANT, definition: { kind: 'agent', name: 'agent', model: 'priced', tools: [readFileTool()], compaction: 'off' }, input: 'go' });
    await settled(w, run.id);
    const [call] = await w.interrupts.openUnderRoot(TENANT, run.id);
    await w.interrupts.resolve(TENANT, call!.id, { outcome: 'success', output: 'x' }, 't');
    await settled(w, run.id);

    const summary = await w.usage.summary(TENANT, new Date(0), new Date(w.clock.now().getTime() + 1));
    expect(summary).toMatchObject({ calls: 2, usage: { inputTokens: 3_000, outputTokens: 300 } });
    // $3 and $15 per million: 3000 × 3 + 300 × 15 micros.
    expect(summary.costMicros).toBe(13_500);
    expect(summary.byModel).toEqual([expect.objectContaining({ modelId: 'priced', provider: 'anthropic', credentialSource: 'platform', calls: 2 })]);
  });

  test('a turn answered from the cache called nothing and is not counted', async () => {
    const w = world([{ text: 'hello' }, { text: 'hello' }], { plugins: { cache: { kind: 'cache' } } });
    const definition = { kind: 'agent' as const, name: 'agent', model: 'priced', compaction: 'off' as const, plugins: ['cache'] };
    for (let i = 0; i < 2; i += 1) {
      const { run } = await w.runs.start({ tenantId: TENANT, definition, input: 'same question' });
      await settled(w, run.id);
    }
    expect((await w.usage.summary(TENANT, new Date(0), new Date(w.clock.now().getTime() + 1))).calls).toBe(1);
  });

  test('a call past a model\'s long-prompt threshold is priced at the long-prompt rate, all of it', () => {
    const haiku = must(supportedModel('claude-haiku-5-5'));
    // 100K input and 1K output at $0.10 / $0.50, in micros.
    expect(costMicros(haiku, { inputTokens: 100_000, outputTokens: 1_000 })).toBe(10_000 + 500);
    // One more input token and the whole call is $0.50 / $2.50.
    expect(costMicros(haiku, { inputTokens: 100_001, outputTokens: 1_000 })).toBe(Math.round(100_001 * 0.5 + 1_000 * 2.5));
    expect(costMicros(must(supportedModel('claude-opus-5-5')), { inputTokens: 500_000, outputTokens: 0 })).toBe(2_000_000);
  });
});

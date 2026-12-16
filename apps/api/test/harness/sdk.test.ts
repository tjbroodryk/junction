import { describe, expect, test } from 'bun:test';
import { $, tools, workflow } from '@junction/sdk';
import { z } from 'zod';
import { TENANT, settled, world } from './support.js';

/**
 * What the SDK builds is what runs: a workflow written with it is stored
 * through the workflow service and run by name on the harness.
 */
describe('SDK-built workflows', () => {
  const lookup = tools.direct('lookup', { input: z.object({ sku: z.string() }), output: z.object({ price: z.number() }) });

  const quote = workflow('quote', { input: z.object({ items: z.array(z.object({ sku: z.string(), qty: z.number() })), vip: z.boolean() }) }, (w) => {
    const priced = w.map('priced', w.input.items, { as: 'item', concurrency: 2 }, (m, item) => {
      const price = m.tool('price', lookup, { sku: item.sku });
      return { sku: item.sku, total: $.mul(price.output.price, item.qty) };
    });
    const sum = w.value('sum', $.cel<number>('nodes.priced.output.map(p, p.total).exists(t, t > 100.0) ? 1.0 : 0.0'));
    const tier = w.branch('tier', [[w.input.vip, () => 'vip'] as const, [$.gt(sum.output, 0), () => 'big'] as const], { else: () => 'standard' });
    return { lines: priced.output, tier: tier.output };
  });

  test('runs as submitted, answering its tool calls', async () => {
    const w = world();
    expect(quote.validate()).toEqual([]);

    const { run } = await w.runs.start({ tenantId: TENANT, definition: quote.definition, input: { items: [{ sku: 'a', qty: 2 }, { sku: 'b', qty: 30 }], vip: false } });
    await settled(w, run.id);

    const calls = (await w.interrupts.openUnderRoot(TENANT, run.id)).filter((i) => i.kind === 'tool_call');
    expect(calls.map((c) => (c.payload.input as { sku: string }).sku).sort()).toEqual(['a', 'b']);
    for (const call of calls) {
      const sku = (call.payload.input as { sku: string }).sku;
      await w.interrupts.resolve(TENANT, call.id, { outcome: 'success', output: { price: sku === 'a' ? 5 : 4 } }, 'caller');
    }

    const done = await settled(w, run.id);
    expect(done.status).toBe('completed');
    expect(done.output).toEqual({ lines: [{ sku: 'a', total: 10 }, { sku: 'b', total: 120 }], tier: 'big' });
  });
});

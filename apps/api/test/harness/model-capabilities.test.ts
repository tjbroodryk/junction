import { describe, expect, test } from 'bun:test';
import type { WorkflowDefinition } from '@junction/shared/v1';
import { TENANT, readFileTool, settled, world } from './support.js';

const verdict = { type: 'object', properties: { urgent: { type: 'boolean', description: 'Is it urgent?' } }, required: ['urgent'] };

describe('a structured-only model', () => {
  test('answers an agent that asks for an output schema and offers no tools', async () => {
    const w = world([{ text: '{"urgent":true}' }]);
    const { run } = await w.runs.start({ tenantId: TENANT, definition: { kind: 'agent', name: 'agent', model: 'decider', outputSchema: verdict, compaction: 'off' }, input: 'Payouts failing for 3 days!' });
    const done = await settled(w, run.id);
    expect(done.status).toBe('completed');
    expect((done.output as { structured: unknown }).structured).toEqual({ urgent: true });
  });

  test('is refused, before any call, given tools or no output schema', async () => {
    const w = world([{ text: '{}' }]);
    const withTools = await w.runs.start({
      tenantId: TENANT,
      definition: { kind: 'agent', name: 'agent', model: 'decider', tools: [readFileTool()], outputSchema: verdict, compaction: 'off' },
      input: 'x',
    });
    const refused = await settled(w, withTools.run.id);
    expect(refused).toMatchObject({ status: 'failed', error: { kind: 'model_unsupported' } });
    expect(refused.error?.message).toContain('cannot be given tools');

    const unshaped = await w.runs.start({ tenantId: TENANT, definition: { kind: 'agent', name: 'agent', model: 'decider', compaction: 'off' }, input: 'x' });
    expect((await settled(w, unshaped.run.id)).error?.message).toContain('give the agent or llm node an output schema');
    expect(w.model.requests).toHaveLength(0);
  });

  test('is a workflow llm node with an output', async () => {
    const w = world([{ text: '{"urgent":false}' }]);
    const triage: WorkflowDefinition = {
      kind: 'workflow',
      schemaVersion: 1,
      name: 'triage',
      inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
      nodes: [{ id: 'decide', type: 'llm', model: 'decider', prompt: { $expr: 'input.text' }, outputSchema: verdict }],
      output: { urgent: { $expr: 'nodes.decide.output.urgent' } },
    };
    const { run } = await w.runs.start({ tenantId: TENANT, definition: triage, input: { text: 'when you get a chance' } });
    expect((await settled(w, run.id)).output).toEqual({ urgent: false });
  });
});

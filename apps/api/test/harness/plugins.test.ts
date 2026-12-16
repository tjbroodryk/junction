import { describe, expect, test } from 'bun:test';
import type { Run } from '../../src/harness/domain/run.js';
import { isTerminalRun } from '../../src/harness/domain/run.js';
import { TENANT, readFileTool, settled, stepFrames, tickTo, world, type World } from './support.js';

/** Through every retry wait to the run's end. */
async function finished(w: World, runId: string): Promise<Run> {
  let run = await settled(w, runId);
  for (let i = 0; i < 20 && !isTerminalRun(run.status); i += 1) run = await tickTo(w, runId);
  return run;
}

const outage = { fail: { status: 503, message: 'overloaded' } };
const verdict = { type: 'object', properties: { urgent: { type: 'boolean' } }, required: ['urgent'] };

describe('the fallback plugin', () => {
  test('a run that does not opt in stays on its model', async () => {
    const w = world([outage, outage, outage, outage, outage], { plugins: { failover: { kind: 'fallback', models: ['fallback'] } } });
    const { run } = await w.runs.start({ tenantId: TENANT, definition: { kind: 'agent', name: 'agent', model: 'primary', compaction: 'off' }, input: 'go' });
    expect((await finished(w, run.id)).status).toBe('failed');
    expect(new Set(w.model.requests.map((r) => r.modelId))).toEqual(new Set(['primary']));
  });

  test('walks the chain, two attempts a model, past one that cannot take the turn', async () => {
    const w = world([outage, outage, outage, outage, { text: 'done' }], {
      plugins: { failover: { kind: 'fallback', models: ['notools', 'fallback', 'cheap'], breaker: false } },
    });
    const { run } = await w.runs.start({
      tenantId: TENANT,
      definition: { kind: 'agent', name: 'agent', model: 'primary', tools: [readFileTool()], plugins: ['failover'], compaction: 'off' },
      input: 'go',
    });
    expect((await finished(w, run.id)).status).toBe('completed');
    // `notools` cannot take a turn that offers tools, so it is passed over.
    expect(w.model.requests.map((r) => r.modelId)).toEqual(['primary', 'primary', 'fallback', 'fallback', 'cheap']);
  });

  test('an overflow moves at once to a model with a bigger window', async () => {
    const w = world([{ fail: { status: 400, message: 'prompt is too long: 9000 tokens > 8000 maximum' } }, { text: 'fits now' }], {
      plugins: { roomy: { kind: 'fallback', models: ['primary', 'big'], on: ['context_overflow'], breaker: false } },
    });
    const { run } = await w.runs.start({ tenantId: TENANT, definition: { kind: 'agent', name: 'agent', model: 'small', plugins: ['roomy'], compaction: 'off' }, input: 'go' });
    expect((await finished(w, run.id)).status).toBe('completed');
    // `primary` (1M) is bigger than `small`, so it is the next with more room.
    expect(w.model.requests.map((r) => r.modelId)).toEqual(['small', 'primary']);
  });

  test('a model that keeps failing across runs is skipped by later runs until its breaker cools', async () => {
    const w = world([outage, outage, { text: 'from fallback' }, { text: 'straight to fallback' }], {
      plugins: { failover: { kind: 'fallback', models: ['fallback'], breaker: { failures: 2, windowMs: 60_000, cooldownMs: 60_000 } } },
    });
    const definition = { kind: 'agent' as const, name: 'agent', model: 'primary', plugins: ['failover'], compaction: 'off' as const };
    const first = await w.runs.start({ tenantId: TENANT, definition, input: 'one' });
    expect((await finished(w, first.run.id)).status).toBe('completed');
    const second = await w.runs.start({ tenantId: TENANT, definition, input: 'two' });
    expect((await finished(w, second.run.id)).status).toBe('completed');
    expect(w.model.requests.map((r) => r.modelId)).toEqual(['primary', 'primary', 'fallback', 'fallback']);
  });
});

describe('the routing plugin', () => {
  test('the first matching rule picks the model, recorded on a route step before the turn', async () => {
    const w = world([{ text: 'cheap answer' }], {
      plugins: { tiers: { kind: 'routing', rules: [{ when: { tools: true }, model: 'primary' }, { when: { maxPromptTokens: 1_000 }, model: 'cheap' }] } },
    });
    const { run } = await w.runs.start({ tenantId: TENANT, definition: { kind: 'agent', name: 'agent', model: 'primary', plugins: ['tiers'], compaction: 'off' }, input: 'hi' });
    expect((await finished(w, run.id)).status).toBe('completed');
    expect(w.model.requests.map((r) => r.modelId)).toEqual(['cheap']);
    const [route] = await stepFrames(w, run.id);
    expect(route).toMatchObject({ key: 'turn:1:route', output: { from: 'primary', to: 'cheap', reason: 'rule:1' } });
  });

  test('a classifier picks among the models it is given', async () => {
    const w = world([{ text: '{"model":"big"}' }, { text: 'from big' }], {
      plugins: { smart: { kind: 'routing', classifier: { model: 'decider', models: { cheap: 'Short, simple questions', big: 'Long documents' } } } },
    });
    const { run } = await w.runs.start({ tenantId: TENANT, definition: { kind: 'agent', name: 'agent', model: 'primary', plugins: ['smart'], compaction: 'off' }, input: 'Summarise this 300-page filing.' });
    expect((await finished(w, run.id)).status).toBe('completed');
    expect(w.model.requests.map((r) => r.modelId)).toEqual(['decider', 'big']);
    expect(w.model.requests[0]?.outputSchema).toMatchObject({ properties: { model: { oneOf: [{ const: 'cheap' }, { const: 'big' }] } } });
  });

  test('a classifier that fails keeps the model the definition asked for', async () => {
    const w = world([{ fail: { status: 401, message: 'bad key' } }, { text: 'from primary' }], {
      plugins: { smart: { kind: 'routing', classifier: { model: 'decider', models: { cheap: 'easy', big: 'hard' } } } },
    });
    const { run } = await w.runs.start({ tenantId: TENANT, definition: { kind: 'agent', name: 'agent', model: 'primary', plugins: ['smart'], compaction: 'off' }, input: 'hi' });
    expect((await finished(w, run.id)).status).toBe('completed');
    const [route] = await stepFrames(w, run.id);
    expect(route?.output).toMatchObject({ to: 'primary', reason: 'classifier:failed' });
  });
});

describe('the structured-output plugin', () => {
  test('a model that cannot follow a schema answers freely; the plugin\'s model writes the JSON', async () => {
    const w = world([{ text: 'Yes, this is urgent: payouts are failing.' }, { text: '{"urgent":true}' }], {
      plugins: { json: { kind: 'structured-output', model: 'cheap' } },
    });
    const { run } = await w.runs.start({
      tenantId: TENANT,
      definition: { kind: 'agent', name: 'agent', model: 'freeform', outputSchema: verdict, plugins: ['json'], compaction: 'off' },
      input: 'Payouts failing for 3 days',
    });
    const done = await finished(w, run.id);
    expect(done.status).toBe('completed');
    expect((done.output as { structured: unknown }).structured).toEqual({ urgent: true });
    expect(w.model.requests.map((r) => [r.modelId, r.outputSchema !== undefined])).toEqual([
      ['freeform', false],
      ['cheap', true],
    ]);
  });
});

describe('plugins by name', () => {
  test('a run naming a plugin the deployment does not define is refused', async () => {
    const w = world([], { plugins: { failover: { kind: 'fallback', models: ['fallback'] } } });
    await expect(w.runs.start({ tenantId: TENANT, definition: { kind: 'agent', name: 'agent', model: 'primary', plugins: ['nope'] }, input: 'x' })).rejects.toMatchObject({
      problems: [{ path: '/plugins/0', message: 'there is no plugin "nope" in this install; it has failover' }],
    });
  });

  test('a workflow llm node opts in through the workflow', async () => {
    const w = world([outage, outage, { text: 'saved' }], { plugins: { failover: { kind: 'fallback', models: ['fallback'], breaker: false } } });
    const { run } = await w.runs.start({
      tenantId: TENANT,
      definition: {
        kind: 'workflow',
        schemaVersion: 1,
        name: 'resilient',
        plugins: ['failover'],
        inputSchema: { type: 'object' },
        nodes: [{ id: 'say', type: 'llm', model: 'primary', prompt: 'hello' }],
        output: { $expr: 'nodes.say.output' },
      },
      input: {},
    });
    expect((await finished(w, run.id)).status).toBe('completed');
    expect(w.model.requests.map((r) => r.modelId)).toEqual(['primary', 'primary', 'fallback']);
  });
});

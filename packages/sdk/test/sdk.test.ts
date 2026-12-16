import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { $, Junction, JunctionError, agent, tools, workflow } from '../src/index.js';
import { ticketTriage } from './ticket-triage.js';

describe('the SDK', () => {
  test('builds the docs example into a definition the validator accepts', () => {
    expect(ticketTriage.validate()).toEqual([]);
  });

  test('references and helpers compile to CEL', () => {
    const [support, classify, docs, score, route] = ticketTriage.definition.nodes as unknown as Record<string, unknown>[];
    expect(support).toMatchObject({ id: 'support', type: 'guard', when: { $expr: '(input.ticket.channel) in (["web", "email"])' } });
    expect(classify).toMatchObject({ prompt: { $tpl: 'Classify this ticket:\n${input.ticket.text}' }, outputSchema: { type: 'object', required: ['label'] } });
    expect(docs).toMatchObject({ args: { query: { $expr: 'input.ticket.text' } }, policy: { onError: 'continue' } });
    expect(score).toMatchObject({
      items: { $expr: '((nodes.docs.error) == null) ? (nodes.docs.output) : ([])' },
      as: 'doc',
      concurrency: 5,
      block: { output: { id: { $expr: 'doc.id' }, score: { $expr: 'nodes.relevance.output.score' } } },
    });
    expect((route as { cases: unknown[] }).cases[0]).toMatchObject({ when: { $expr: '(nodes.classify.output.label) == ("bug")' } });
    expect(ticketTriage.definition.output).toEqual({
      label: { $expr: 'nodes.classify.output.label' },
      relevant: { $expr: '(nodes.score.output).filter(_x0, (_x0.score) > (0.5))' },
      route: { $expr: 'nodes.route.output' },
    });
  });

  test('the same workflow always compiles to the same JSON', () => {
    const build = () =>
      workflow('n', { input: z.object({ xs: z.array(z.object({ ys: z.array(z.number()) })) }) }, (w) =>
        $.map(w.input.xs, (x) => $.filter(x.ys, (y) => $.gt(y, 1))),
      ).definition;
    expect(JSON.stringify(build())).toBe(JSON.stringify(build()));
    expect(build().output).toEqual({ $expr: '(input.xs).map(_x0, (_x0.ys).filter(_x1, (_x1) > (1.0)))' });
  });

  test('a duplicate id fails while building, before anything is submitted', () => {
    expect(() =>
      workflow('dup', { input: z.object({}) }, (w) => {
        w.value('a', 1);
        w.value('a', 2);
        return null;
      }),
    ).toThrow('node id "a" is used twice');
  });

  test('a reference to a node out of scope is reported by validate, with a pointer', () => {
    const spec = workflow('scope', { input: z.object({ xs: z.array(z.string()) }) }, (w) => {
      let inner: { output: unknown } | undefined;
      w.map('each', w.input.xs, { as: 'x' }, (m, x) => {
        inner = m.value('shout', m.t`${x}!`);
        return inner.output;
      });
      return inner?.output;
    });
    expect(spec.validate()).toEqual([{ path: '/output', message: '"nodes.shout.output" reads nodes.shout, which is inside another block; read that block\'s output instead' }]);
  });

  test('a repeat compiles its body, its until and its options, and types its output by the body', () => {
    const status = tools.direct('export_status', {
      input: z.object({ jobId: z.string() }),
      output: z.object({ state: z.enum(['running', 'done', 'failed']), url: z.string().nullable() }),
    });
    const spec = workflow('export', { input: z.object({ jobId: z.string() }) }, (w) => {
      const poll = w.repeat('poll', { maxIterations: 20, intervalMs: 30_000 }, (r, { iteration }) => {
        const check = r.tool('check', status, { jobId: w.input.jobId });
        r.until($.or($.in(check.output.state, ['done', 'failed']), $.gte(iteration, 19)));
        return check.output;
      }, { resources: [{ key: 'poll:export' }] });
      $.eq(poll.output.state, 'done');
      // @ts-expect-error the body's output has no state 'gone'
      $.eq(poll.output.state, 'gone');
      return poll.output.url;
    });

    expect(spec.validate()).toEqual([]);
    expect(spec.definition.nodes[0]).toEqual({
      id: 'poll',
      type: 'repeat',
      maxIterations: 20,
      intervalMs: 30_000,
      block: { nodes: [expect.objectContaining({ id: 'check', type: 'tool' })], output: { $expr: 'nodes.check.output' } },
      until: { $expr: expect.stringContaining('nodes.check.output.state') },
      policy: { resources: [{ key: 'poll:export' }] },
    });
  });

  test('a repeat hands its body previous, initial on the first iteration, and refuses a body with no until', () => {
    const spec = workflow('refine', { input: z.object({}) }, (w) => {
      const refine = w.repeat('refine', { maxIterations: 4, initial: 'first draft', as: 'draft' }, (r, { previous }) => {
        const write = r.value('write', r.t`better than ${previous}`);
        r.until($.gte($.size(write.output), 40));
        return write.output;
      });
      return refine.output;
    });
    expect(spec.validate()).toEqual([]);
    expect(spec.definition.nodes[0]).toMatchObject({ as: 'draft', initial: 'first draft', block: { nodes: [{ value: { $tpl: 'better than ${draft}' } }] } });

    expect(() => workflow('loose', { input: z.object({}) }, (w) => w.repeat('loop', { maxIterations: 2 }, (r) => r.value('v', 1).output).output)).toThrow(
      'repeat "loop" never calls r.until(…)',
    );
  });

  test('tools carry their schemas; agent tools default to a prompt', () => {
    const helper = tools.agent('helper', agent({ name: 'helper', model: 'cheap', output: z.object({ ok: z.boolean() }) }));
    expect(helper.definition).toMatchObject({ type: 'agent', name: 'helper', agent: { model: 'cheap', outputSchema: { type: 'object' } } });
    expect(tools.workflow(ticketTriage).definition).toMatchObject({ type: 'workflow', name: 'ticket-triage', workflow: { name: 'ticket-triage' } });
    expect(tools.workflow(ticketTriage).definition).not.toHaveProperty('workflow.kind');
  });

  test('types: references are typed by the schemas they come from', () => {
    workflow('types', { input: z.object({ n: z.number() }) }, (w) => {
      const label = w.llm('l', { model: 'm', prompt: 'p', output: z.object({ label: z.enum(['a', 'b']) }) });
      $.eq(label.output.label, 'a');
      // @ts-expect-error 'c' is not one of the labels
      $.eq(label.output.label, 'c');
      // @ts-expect-error the input has no field m
      w.input.m;
      return null;
    });
  });

  test('the client sends definitions and surfaces problems', async () => {
    const sent: { method: string; url: string; body: unknown }[] = [];
    const fake = (async (url: string, init: RequestInit) => {
      sent.push({ method: String(init.method), url, body: init.body ? JSON.parse(String(init.body)) : undefined });
      return new Response(JSON.stringify({ statusCode: 422, error: 'definition_invalid', message: 'bad', problems: [{ path: '/output', message: 'x' }] }), { status: 422 });
    }) as unknown as typeof fetch;
    const junction = new Junction({ apiKey: 'ck_test', baseUrl: 'http://junction.test/', fetch: fake }).tenant('acme');

    const failure = await junction.workflows.start(ticketTriage, { input: { ticket: { text: 't', channel: 'web' } } }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(JunctionError);
    expect((failure as JunctionError).problems).toEqual([{ path: '/output', message: 'x' }]);
    expect(sent[0]).toMatchObject({ method: 'POST', url: 'http://junction.test/v1/runs' });
    expect(sent[0]?.body).toEqual({ input: { ticket: { text: 't', channel: 'web' } }, definition: ticketTriage.definition });
  });

  test("a tenant client names its tenant in the header; the service client names each call's", async () => {
    const sent: { url: string; headers: Record<string, string>; body: unknown }[] = [];
    const fake = (async (url: string, init: RequestInit) => {
      sent.push({ url, headers: init.headers as Record<string, string>, body: init.body ? JSON.parse(String(init.body)) : undefined });
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;

    const junction = new Junction({ apiKey: 'k', fetch: fake });
    await junction.tenant('acme').runs.get('run_1');
    expect(sent[0]?.headers).toMatchObject({ authorization: 'Bearer k', 'junction-tenant': 'acme' });

    await junction.toolCalls.lease({ queues: ['q'] });
    expect(sent[1]?.headers['junction-tenant']).toBeUndefined();
    await junction.interrupts.resolve('int_1', { outcome: 'ok' }, 'w', 'shop-7', 2);
    expect(sent[2]?.headers['junction-tenant']).toBe('shop-7');
    expect(sent[2]?.body).toEqual({ resolution: { outcome: 'ok' }, resolvedBy: 'w', handout: 2 });
    await junction.toolCalls.renew('int_1', 5_000, 'shop-7');
    expect(sent[3]).toMatchObject({ headers: { 'junction-tenant': 'shop-7' }, body: { leaseMs: 5_000 } });

    // A tenant client's worker leases that tenant's calls alone and resolves them as its own.
    await junction.tenant('acme').toolCalls.lease({ queues: ['q'] });
    expect(sent[4]?.headers['junction-tenant']).toBe('acme');
  });
});

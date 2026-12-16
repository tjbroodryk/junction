import { describe, expect, test } from 'bun:test';
import type { WorkflowDefinition, WorkflowNode } from '@junction/shared/v1';
import { TENANT, readFileTool, settled, tickTo, world, type World } from './support.js';

function workflow(nodes: WorkflowNode[], output: WorkflowDefinition['output'], inputSchema: Record<string, unknown> = { type: 'object' }): WorkflowDefinition {
  return { kind: 'workflow', schemaVersion: 1, name: 'test-flow', inputSchema, nodes, output };
}

async function openOf(w: World, runId: string, kind: string) {
  return (await w.interrupts.openUnderRoot(TENANT, runId)).filter((interrupt) => interrupt.kind === kind);
}

async function frameKeys(w: World, runId: string) {
  return (await w.store.listFrames(runId)).map((frame) => frame.key);
}

/** The example from docs/workflows.md, with the stored-version ref inlined as it is on submit. */
function ticketTriage(): WorkflowDefinition {
  return {
    kind: 'workflow',
    schemaVersion: 1,
    name: 'ticket-triage',
    inputSchema: {
      type: 'object',
      properties: { ticket: { type: 'object', properties: { text: { type: 'string' }, channel: { type: 'string' } }, required: ['text', 'channel'] } },
      required: ['ticket'],
    },
    nodes: [
      { id: 'support', type: 'guard', when: { $expr: "input.ticket.channel in ['web', 'email']" } },
      {
        id: 'classify',
        type: 'llm',
        model: 'primary',
        prompt: { $tpl: 'Classify this ticket:\n${input.ticket.text}' },
        outputSchema: { type: 'object', properties: { label: { enum: ['bug', 'billing', 'other'] } }, required: ['label'] },
      },
      {
        id: 'docs',
        type: 'tool',
        tool: { type: 'direct', name: 'search_docs', inputSchema: { type: 'object' }, outputSchema: { type: 'array' } },
        args: { query: { $expr: 'input.ticket.text' } },
        policy: { onError: 'continue' },
      },
      {
        id: 'score',
        type: 'map',
        items: { $expr: 'nodes.docs.error == null ? nodes.docs.output : []' },
        as: 'doc',
        concurrency: 5,
        block: {
          nodes: [
            {
              id: 'relevance',
              type: 'llm',
              model: 'cheap',
              prompt: { $tpl: 'Is this relevant?\n${doc.text}' },
              outputSchema: { type: 'object', properties: { score: { type: 'number' } }, required: ['score'] },
            },
          ],
          output: { id: { $expr: 'doc.id' }, score: { $expr: 'nodes.relevance.output.score' } },
        },
      },
      {
        id: 'route',
        type: 'branch',
        cases: [
          {
            when: { $expr: "nodes.classify.output.label == 'bug'" },
            block: {
              nodes: [
                {
                  id: 'investigate',
                  type: 'tool',
                  tool: {
                    type: 'workflow',
                    name: 'investigate',
                    workflow: {
                      schemaVersion: 1,
                      name: 'investigate-bug',
                      inputSchema: { type: 'object' },
                      nodes: [{ id: 'note', type: 'value', value: { $tpl: 'looked at ${input.ticket.text}' } }],
                      output: { note: { $expr: 'nodes.note.output' } },
                    },
                  },
                  args: { ticket: { $expr: 'input.ticket' } },
                },
              ],
              output: { $expr: 'nodes.investigate.output' },
            },
          },
        ],
        else: { nodes: [], output: { handled: false } },
      },
    ],
    output: {
      label: { $expr: 'nodes.classify.output.label' },
      relevant: { $expr: 'nodes.score.output.filter(d, d.score > 0.5)' },
      route: { $expr: 'nodes.route.output' },
    },
  };
}

describe('workflows', () => {
  test('the docs example runs end to end', async () => {
    const w = world([{ text: '{"label": "bug"}' }, { text: '{"score": 0.9}' }, { text: '{"score": 0.9}' }]);
    const { run } = await w.runs.start({ tenantId: TENANT, definition: ticketTriage(), input: { ticket: { text: 'export 500s', channel: 'web' } } });

    await settled(w, run.id);
    const [docs] = await openOf(w, run.id, 'tool_call');
    expect(docs?.payload.input).toEqual({ query: 'export 500s' });
    expect((w.model.requests[0]!.messages[0]!.parts[0] as { text: string }).text).toBe('Classify this ticket:\nexport 500s');
    // A branch waiting on its caller does not hold up the others: route and
    // its child workflow finish while docs is still open.
    expect((await w.store.listChildRuns(run.id))[0]?.status).toBe('completed');

    await w.interrupts.resolve(TENANT, docs!.id, { outcome: 'success', output: [{ id: 'a', text: 'export guide' }, { id: 'b', text: 'billing faq' }] }, 'caller');
    const done = await settled(w, run.id);

    expect(done.status).toBe('completed');
    expect(done.output).toEqual({
      label: 'bug',
      relevant: [{ id: 'a', score: 0.9 }, { id: 'b', score: 0.9 }],
      route: { note: 'looked at export 500s' },
    });
    const keys = await frameKeys(w, run.id);
    expect(keys).toContain('node:score[0]/relevance');
    expect(keys).toContain('node:score[1]/relevance');
    expect(keys).toContain('node:route/case:0/investigate');
    // One child workflow for the route, and a child agent run per llm node instance.
    const children = await w.store.listChildRuns(run.id);
    expect(children.filter((child) => child.processKind === 'workflow')).toHaveLength(1);
    expect(children.filter((child) => child.processKind === 'agent')).toHaveLength(3);
  });

  test('an llm node is an agent run: it can call tools, loop, and be compacted', async () => {
    const w = world([
      { toolCalls: [{ toolCallId: 'c1', toolName: 'read_file', input: { path: 'notes.md' } }] },
      { text: '{"verdict": "ship"}' },
    ]);
    const def = workflow(
      [
        {
          id: 'review',
          type: 'llm',
          model: 'primary',
          system: 'You review notes.',
          prompt: { $tpl: 'Review ${input.topic}' },
          tools: [readFileTool()],
          outputSchema: { type: 'object', properties: { verdict: { type: 'string' } }, required: ['verdict'] },
          compaction: { kind: 'policy', policy: { strategy: 'truncate', keepRecent: 2 } },
        },
      ],
      { $expr: 'nodes.review.output' },
    );
    const { run } = await w.runs.start({ tenantId: TENANT, definition: def, input: { topic: 'release' } });
    await settled(w, run.id);

    const [child] = await w.store.listChildRuns(run.id);
    expect(child).toMatchObject({ processKind: 'agent', processName: `${def.name}.review` });
    expect((child!.definition as { compaction: unknown }).compaction).toMatchObject({ kind: 'policy', policy: { strategy: 'truncate' } });
    const [call] = await openOf(w, run.id, 'tool_call');
    expect(call?.payload.toolName).toBe('read_file');

    await w.interrupts.resolve(TENANT, call!.id, { outcome: 'success', output: 'all good' }, 'caller');
    const done = await settled(w, run.id);
    expect(done.status).toBe('completed');
    expect(done.output).toEqual({ verdict: 'ship' });
  });

  test('a guard that fails ends the workflow before the nodes it gates, with its otherwise as the output', async () => {
    const w = world();
    const { run } = await w.runs.start({ tenantId: TENANT, definition: ticketTriage(), input: { ticket: { text: 'hi', channel: 'phone' } } });
    const done = await settled(w, run.id);
    expect(done.status).toBe('completed');
    expect(done.output).toBeNull();
    expect(w.model.requests).toHaveLength(0);
    expect(await frameKeys(w, run.id)).toEqual(['node:support']);

    const withOtherwise = world();
    const def = workflow([{ id: 'only', type: 'guard', when: false, otherwise: { skipped: true } }, { id: 'v', type: 'value', value: 1 }], { $expr: 'nodes.v.output' });
    const second = await withOtherwise.runs.start({ tenantId: TENANT, definition: def, input: {} });
    expect((await settled(withOtherwise, second.run.id)).output).toEqual({ skipped: true });
  });

  test('nodes that read only the input run together', async () => {
    const w = world([{ text: 'one' }, { text: 'two' }]);
    const def = workflow(
      [
        { id: 'a', type: 'llm', model: 'cheap', prompt: { $expr: 'input.text' } },
        { id: 'b', type: 'llm', model: 'cheap', prompt: { $tpl: 'again: ${input.text}' } },
      ],
      { both: { $expr: '[nodes.a.output, nodes.b.output]' } },
    );
    const { run } = await w.runs.start({ tenantId: TENANT, definition: def, input: { text: 'hello' } });
    const done = await settled(w, run.id);
    expect(done.status).toBe('completed');
    expect((done.output as { both: string[] }).both.map((s) => s.trim()).sort()).toEqual(['one', 'two']);
  });

  describe('map', () => {
    test('runs its block per item and hands on the outputs in item order', async () => {
      const w = world();
      const def = workflow(
        [
          {
            id: 'each',
            type: 'map',
            items: { $expr: 'input.words' },
            as: 'word',
            block: { nodes: [{ id: 'shout', type: 'value', value: { $tpl: '${word}!' } }], output: { $tpl: '${index}:${nodes.shout.output}' } },
          },
        ],
        { $expr: 'nodes.each.output' },
      );
      const { run } = await w.runs.start({ tenantId: TENANT, definition: def, input: { words: ['a', 'b', 'c'] } });
      expect((await settled(w, run.id)).output).toEqual(['0:a!', '1:b!', '2:c!']);
    });

    test('holds to its concurrency, starting the next instance as one finishes', async () => {
      const w = world();
      const def = workflow(
        [
          {
            id: 'each',
            type: 'map',
            items: { $expr: 'input.items' },
            as: 'item',
            concurrency: 2,
            block: { nodes: [{ id: 'ask', type: 'human_input', prompt: { $expr: 'item' } }], output: { $expr: 'nodes.ask.output' } },
          },
        ],
        { $expr: 'nodes.each.output' },
      );
      const { run } = await w.runs.start({ tenantId: TENANT, definition: def, input: { items: ['x', 'y', 'z'] } });
      await settled(w, run.id);
      const first = await openOf(w, run.id, 'human_input');
      expect(first.map((i) => i.payload.prompt).sort()).toEqual(['x', 'y']);

      await w.interrupts.resolve(TENANT, first.find((i) => i.payload.prompt === 'x')!.id, { value: 'X' }, 'person');
      await settled(w, run.id);
      const second = await openOf(w, run.id, 'human_input');
      expect(second.map((i) => i.payload.prompt).sort()).toEqual(['y', 'z']);

      for (const interrupt of second) await w.interrupts.resolve(TENANT, interrupt.id, { value: String(interrupt.payload.prompt).toUpperCase() }, 'person');
      expect((await settled(w, run.id)).output).toEqual(['X', 'Y', 'Z']);
    });

    test('drops failed items with onItemError skip, and items a guard stopped', async () => {
      const w = world();
      const def = workflow(
        [
          {
            id: 'each',
            type: 'map',
            items: { $expr: 'input.items' },
            as: 'item',
            onItemError: 'skip',
            block: {
              nodes: [
                { id: 'keep', type: 'guard', when: { $expr: "item != 'drop'" } },
                { id: 'half', type: 'value', value: { $expr: '10.0 / item.n' } },
              ],
              output: { $expr: 'nodes.half.output' },
            },
          },
        ],
        { $expr: 'nodes.each.output' },
      );
      const { run } = await w.runs.start({ tenantId: TENANT, definition: def, input: { items: [{ n: 2 }, 'drop', { m: 1 }, { n: 5 }] } });
      const done = await settled(w, run.id);
      expect(done.status).toBe('completed');
      expect(done.output).toEqual([5, 2]);
    });

    test('an empty list completes at once', async () => {
      const w = world();
      const def = workflow(
        [{ id: 'each', type: 'map', items: [], as: 'item', block: { nodes: [{ id: 'x', type: 'value', value: 1 }], output: 1 } }],
        { $expr: 'nodes.each.output' },
      );
      const { run } = await w.runs.start({ tenantId: TENANT, definition: def, input: {} });
      expect((await settled(w, run.id)).output).toEqual([]);
    });
  });

  describe('repeat', () => {
    const counter = (node: Partial<Extract<WorkflowNode, { type: 'repeat' }>> = {}) =>
      workflow(
        [
          {
            id: 'count',
            type: 'repeat',
            maxIterations: 10,
            initial: 0,
            block: { nodes: [{ id: 'next', type: 'value', value: { $expr: 'previous + 1.0' } }], output: { $expr: 'nodes.next.output' } },
            until: { $expr: 'nodes.next.output >= input.to' },
            ...node,
          },
        ],
        { $expr: 'nodes.count.output' },
      );

    test('runs its block until until holds, handing each iteration the one before', async () => {
      const w = world();
      const { run } = await w.runs.start({ tenantId: TENANT, definition: counter(), input: { to: 3 } });
      const done = await settled(w, run.id);
      expect(done.status).toBe('completed');
      expect(done.output).toBe(3);
      expect(await frameKeys(w, run.id)).toEqual([
        'node:count',
        'node:count/iteration:0:start',
        'node:count/iteration:0/next',
        'node:count/iteration:0:until',
        'node:count/iteration:1:start',
        'node:count/iteration:1/next',
        'node:count/iteration:1:until',
        'node:count/iteration:2:start',
        'node:count/iteration:2/next',
        'node:count/iteration:2:until',
      ]);
    });

    test('runs at least once, and counts iterations from 0', async () => {
      const w = world();
      const def = workflow(
        [{ id: 'once', type: 'repeat', maxIterations: 5, block: { nodes: [], output: { $expr: 'iteration' } }, until: { $expr: 'iteration >= 0' } }],
        { $expr: 'nodes.once.output' },
      );
      const { run } = await w.runs.start({ tenantId: TENANT, definition: def, input: {} });
      expect((await settled(w, run.id)).output).toBe(0);
    });

    test('fails when out of iterations, or hands on the last output with onMax return', async () => {
      const w = world();
      const failing = await w.runs.start({ tenantId: TENANT, definition: counter({ maxIterations: 2 }), input: { to: 5 } });
      const failed = await settled(w, failing.run.id);
      expect(failed.status).toBe('failed');
      expect(failed.error?.kind).toBe('repeat_exhausted');

      const returning = await w.runs.start({ tenantId: TENANT, definition: counter({ maxIterations: 2, onMax: 'return' }), input: { to: 5 } });
      expect((await settled(w, returning.run.id)).output).toBe(2);
    });

    test('running out is a node failure, so onError continue applies', async () => {
      const w = world();
      const def = workflow(
        [
          {
            id: 'count',
            type: 'repeat',
            maxIterations: 1,
            block: { nodes: [], output: 1 },
            until: false,
            policy: { onError: 'continue' },
          },
        ],
        { $expr: 'nodes.count.error.kind' },
      );
      const { run } = await w.runs.start({ tenantId: TENANT, definition: def, input: {} });
      expect((await settled(w, run.id)).output).toBe('repeat_exhausted');
    });

    test('waits intervalMs from one iteration start to the next, durably', async () => {
      const w = world();
      const { run } = await w.runs.start({ tenantId: TENANT, definition: counter({ intervalMs: 1_000 }), input: { to: 3 } });
      const started = w.clock.now().getTime();
      const waiting = await settled(w, run.id);
      expect(waiting.status).toBe('waiting');
      expect(waiting.nextWakeAt?.getTime()).toBe(started + 1_000);

      expect((await tickTo(w, run.id)).nextWakeAt?.getTime()).toBe(started + 2_000);
      const done = await tickTo(w, run.id);
      expect(done.status).toBe('completed');
      expect(done.output).toBe(3);
    });

    test('a block that waits on a person carries on from where it stopped', async () => {
      const w = world();
      const def = workflow(
        [
          {
            id: 'ask',
            type: 'repeat',
            maxIterations: 5,
            block: { nodes: [{ id: 'answer', type: 'human_input', prompt: { $tpl: 'try ${iteration}' } }], output: { $expr: 'nodes.answer.output' } },
            until: { $expr: "nodes.answer.output == 'yes'" },
          },
        ],
        { $expr: 'nodes.ask.output' },
      );
      const { run } = await w.runs.start({ tenantId: TENANT, definition: def, input: {} });
      for (const reply of ['no', 'no', 'yes']) {
        await settled(w, run.id);
        const [open] = await openOf(w, run.id, 'human_input');
        await w.interrupts.resolve(TENANT, open!.id, { value: reply }, 'person');
      }
      const done = await settled(w, run.id);
      expect(done.output).toBe('yes');
      expect((await frameKeys(w, run.id)).filter((k) => k.endsWith('/answer'))).toEqual([
        'node:ask/iteration:0/answer',
        'node:ask/iteration:1/answer',
        'node:ask/iteration:2/answer',
      ]);
    });
  });

  describe('branch', () => {
    const def = workflow(
      [
        {
          id: 'route',
          type: 'branch',
          cases: [
            { when: { $expr: 'input.n > 10.0' }, block: { nodes: [{ id: 'big', type: 'value', value: 'big' }], output: { $expr: 'nodes.big.output' } } },
            { when: { $expr: 'input.n > 0.0' }, block: { nodes: [], output: 'small' } },
          ],
        },
      ],
      { $expr: 'nodes.route.output' },
    );

    test('takes the first case that holds', async () => {
      const w = world();
      const big = await w.runs.start({ tenantId: TENANT, definition: def, input: { n: 50 } });
      const small = await w.runs.start({ tenantId: TENANT, definition: def, input: { n: 5 } });
      expect((await settled(w, big.run.id)).output).toBe('big');
      expect((await settled(w, small.run.id)).output).toBe('small');
      expect(await frameKeys(w, big.run.id)).toEqual(['node:route', 'node:route/case:0/big']);
    });

    test('is null when nothing matched and there is no else', async () => {
      const w = world();
      const { run } = await w.runs.start({ tenantId: TENANT, definition: def, input: { n: -1 } });
      const done = await settled(w, run.id);
      expect(done.status).toBe('completed');
      expect(done.output).toBeNull();
    });
  });

  describe('errors', () => {
    test('onError continue records the error and the workflow reads it', async () => {
      const w = world();
      const def = workflow(
        [
          { id: 'read', type: 'tool', tool: readFileTool(), args: { path: 'a.ts' }, policy: { onError: 'continue' } },
          { id: 'say', type: 'value', value: { $expr: "nodes.read.error == null ? 'ok' : nodes.read.error.message" } },
        ],
        { $expr: 'nodes.say.output' },
      );
      const { run } = await w.runs.start({ tenantId: TENANT, definition: def, input: {} });
      await settled(w, run.id);
      const [call] = await openOf(w, run.id, 'tool_call');
      await w.interrupts.resolve(TENANT, call!.id, { outcome: 'error', errorText: 'no such file' }, 'caller');
      const done = await settled(w, run.id);
      expect(done.status).toBe('completed');
      expect(done.output).toBe('no such file');
    });

    test('an expression that fails at run time fails its node, and the run', async () => {
      const w = world();
      const def = workflow([{ id: 'v', type: 'value', value: { $expr: 'input.missing.deeper' } }], { $expr: 'nodes.v.output' });
      const { run } = await w.runs.start({ tenantId: TENANT, definition: def, input: {} });
      const done = await settled(w, run.id);
      expect(done.status).toBe('failed');
      expect(done.error?.kind).toBe('expression_failed');
      expect(done.error?.message).toContain('input.missing.deeper');
    });

    test('a definition with problems is refused before a run exists, with every problem', async () => {
      const w = world();
      const def = workflow([{ id: 'a', type: 'value', value: { $expr: 'nodes.nope.output' } }], { $expr: 'nodes.b.output' });
      await expect(w.runs.start({ tenantId: TENANT, definition: def, input: {} })).rejects.toMatchObject({
        problems: [
          { path: '/nodes/0/value', message: '"nodes.nope.output" reads nodes.nope, and there is no node "nope"' },
          { path: '/output', message: '"nodes.b.output" reads nodes.b, and there is no node "b"' },
        ],
      });
    });
  });

  describe('waiting', () => {
    test('human_input parks the run, and the answer is the output', async () => {
      const w = world();
      const def = workflow([{ id: 'ask', type: 'human_input', prompt: { $tpl: 'Approve ${input.name}?' } }], { answer: { $expr: 'nodes.ask.output.decision' } });
      const { run } = await w.runs.start({ tenantId: TENANT, definition: def, input: { name: 'thing' } });
      expect((await settled(w, run.id)).status).toBe('waiting');
      const [ask] = await openOf(w, run.id, 'human_input');
      expect(ask?.payload.prompt).toBe('Approve thing?');
      await w.interrupts.resolve(TENANT, ask!.id, { value: { decision: 'yes' } }, 'person');
      expect((await settled(w, run.id)).output).toEqual({ answer: 'yes' });
    });

    test('wait sleeps durably for a time, or until an expression says', async () => {
      const w = world();
      const def = workflow([{ id: 'nap', type: 'wait', until: { kind: 'after', ms: 60_000 } }], { woke: { $expr: 'has(nodes.nap.output.firedAt)' } });
      const { run } = await w.runs.start({ tenantId: TENANT, definition: def, input: {} });
      const waiting = await settled(w, run.id);
      expect(waiting.nextWakeAt?.getTime()).toBe(w.clock.now().getTime() + 60_000);
      w.clock.advance(30_000);
      expect((await settled(w, run.id)).status).toBe('waiting');
      expect((await tickTo(w, run.id)).output).toEqual({ woke: true });

      const until = workflow([{ id: 'nap', type: 'wait', until: { kind: 'at', time: { $expr: 'input.at' } } }], 'done');
      const at = new Date(w.clock.now().getTime() + 5_000).toISOString();
      const second = await w.runs.start({ tenantId: TENANT, definition: until, input: { at } });
      expect((await settled(w, second.run.id)).nextWakeAt?.toISOString()).toBe(at);
    });

    test('one event answers every run waiting for it, in one go, and only those it matches', async () => {
      const w = world();
      const waiter = (ticket: string) => workflow([{ id: 'closed', type: 'wait_event', event: 'ticket.closed', match: `event.ticket == '${ticket}'` }], { by: { $expr: 'nodes.closed.output.by' } });
      const runs = await Promise.all(['t1', 't1', 't1', 't2'].map((ticket) => w.runs.start({ tenantId: TENANT, definition: waiter(ticket), input: {} })));
      for (const { run } of runs) await settled(w, run.id);

      expect(await w.interrupts.deliverEvent(TENANT, 'ticket.closed', { ticket: 't1', by: 'ana' })).toBe(3);
      const after = await Promise.all(runs.map(({ run }) => settled(w, run.id)));
      expect(after.map((run) => run.output)).toEqual([{ by: 'ana' }, { by: 'ana' }, { by: 'ana' }, null]);
      expect(after[3]?.status).toBe('waiting');
    });

    test('wait_event resumes on a matching event, and emit_event delivers one', async () => {
      const w = world();
      const waiter = workflow([{ id: 'closed', type: 'wait_event', event: 'ticket.closed', match: "event.ticket == 't1'" }], { by: { $expr: 'nodes.closed.output.by' } });
      const { run } = await w.runs.start({ tenantId: TENANT, definition: waiter, input: {} });
      await settled(w, run.id);
      expect(await w.interrupts.deliverEvent(TENANT, 'ticket.closed', { ticket: 't2', by: 'bo' })).toBe(0);

      const emitter = workflow([{ id: 'tell', type: 'emit_event', event: 'ticket.closed', payload: { ticket: 't1', by: { $expr: 'input.by' } } }], 'sent');
      const sent = await w.runs.start({ tenantId: TENANT, definition: emitter, input: { by: 'ana' } });
      expect((await settled(w, sent.run.id)).status).toBe('completed');
      expect((await settled(w, run.id)).output).toEqual({ by: 'ana' });
    });

    test('a node with policy.timeoutMs fails once nobody answers in time', async () => {
      const w = world();
      const def = workflow([{ id: 'read', type: 'tool', tool: readFileTool(), args: { path: 'a' }, policy: { timeoutMs: 10_000 } }], { $expr: 'nodes.read.output' });
      const { run } = await w.runs.start({ tenantId: TENANT, definition: def, input: {} });
      await settled(w, run.id);
      const done = await tickTo(w, run.id);
      expect(done.status).toBe('failed');
      expect(done.error?.kind).toBe('interrupt_expired');
    });

    test('wait_group continues once the group settles', async () => {
      const w = world([{ text: 'row 1' }, { text: 'row 2' }]);
      const rows = await Promise.all([1, 2].map((n) => w.runs.start({ tenantId: TENANT, definition: { kind: 'agent', name: 'agent', model: 'cheap' }, input: `row ${n}`, groupKey: 'batch-7' })));
      const def = workflow([{ id: 'wait', type: 'wait_group', groupKey: { $tpl: 'batch-${input.batch}' } }], { completed: { $expr: 'nodes.wait.output.completed' } });
      const { run: fanIn } = await w.runs.start({ tenantId: TENANT, definition: def, input: { batch: 7 } });

      await w.scheduler.settle();
      for (const row of rows) expect((await w.store.getRun(row.run.id))?.status).toBe('completed');
      expect((await w.store.getRun(fanIn.id))?.status).toBe('waiting');

      await w.runs.closeGroup(TENANT, 'batch-7');
      await w.harness.settleGroupIfDone(TENANT, 'batch-7');
      expect((await settled(w, fanIn.id)).output).toEqual({ completed: 2 });
    });
  });

  test('the sweeper wakes a run whose wake was lost', async () => {
    const w = world([{ text: 'late but fine' }]);
    const { run } = await w.runs.start({ tenantId: TENANT, definition: { kind: 'agent', name: 'agent', model: 'primary' }, input: 'go' });
    // Drop the wake the start scheduled, as a pod dying between the row
    // write and the send would.
    w.scheduler.dropPending();
    await w.scheduler.settle();
    expect((await w.store.getRun(run.id))?.status).toBe('queued');
    expect((await w.sweeper.sweep()).wokeRuns).toBe(1);
    expect((await settled(w, run.id)).status).toBe('completed');
  });

  describe('tools', () => {
    const shoutTool = {
      type: 'workflow' as const,
      name: 'shout',
      workflow: {
        schemaVersion: 1 as const,
        name: 'shout',
        inputSchema: { type: 'object', properties: { word: { type: 'string' } }, required: ['word'] },
        nodes: [{ id: 'loud', type: 'value' as const, value: { $tpl: '${input.word}!' } }],
        output: { loud: { $expr: 'nodes.loud.output' } },
      },
    };

    test('a direct tool node opens the tool_call a model would, with its args', async () => {
      const w = world();
      const def = workflow([{ id: 'read', type: 'tool', tool: readFileTool(), args: { path: { $expr: 'input.file' } } }], { got: { $expr: 'nodes.read.output.content' } });
      const { run } = await w.runs.start({ tenantId: TENANT, definition: def, input: { file: 'a.ts' } });
      await settled(w, run.id);
      const [call] = await openOf(w, run.id, 'tool_call');
      expect(call?.payload).toMatchObject({ toolName: 'read_file', input: { path: 'a.ts' } });
      await w.interrupts.resolve(TENANT, call!.id, { outcome: 'success', output: { content: 'hi' } }, 'caller');
      expect((await settled(w, run.id)).output).toEqual({ got: 'hi' });
    });

    test("args a tool's schema refuses fail the node", async () => {
      const w = world();
      const def = workflow([{ id: 'read', type: 'tool', tool: readFileTool(), args: { file: 'wrong' } }], null);
      const { run } = await w.runs.start({ tenantId: TENANT, definition: def, input: {} });
      const done = await settled(w, run.id);
      expect(done.status).toBe('failed');
      expect(done.error?.kind).toBe('workflow_invalid');
    });

    test('an agent can call a workflow tool and reads its output as the tool result', async () => {
      const w = world([{ toolCalls: [{ toolCallId: 'c1', toolName: 'shout', input: { word: 'hey' } }] }, { text: 'it said hey!' }]);
      const { run } = await w.runs.start({ tenantId: TENANT, definition: { kind: 'agent', name: 'agent', model: 'primary', tools: [shoutTool] }, input: 'shout hey' });
      expect((await settled(w, run.id)).status).toBe('completed');
      expect((await w.store.listChildRuns(run.id))[0]?.output).toEqual({ loud: 'hey!' });
    });

    test("a child run takes its parent's priority", async () => {
      const w = world([{ toolCalls: [{ toolCallId: 'c1', toolName: 'shout', input: { word: 'hey' } }] }, { text: 'done' }]);
      const { run } = await w.runs.start({ tenantId: TENANT, definition: { kind: 'agent', name: 'agent', model: 'primary', tools: [shoutTool] }, input: 'shout hey', priority: 6 });
      await settled(w, run.id);
      expect((await w.store.listChildRuns(run.id))[0]?.priority).toBe(6);
    });

    test('an approval in front of an agent tool node starts the child once granted', async () => {
      const w = world([{ text: 'hello there' }]);
      const def = workflow(
        [{ id: 'greet', type: 'tool', policy: { approval: 'manual' }, tool: { type: 'agent', name: 'greeter', agent: { name: 'greeter', model: 'cheap' }, prompt: 'Say hello to ${input.who}' }, args: { who: { $expr: 'input.who' } } }],
        { $expr: 'nodes.greet.output' },
      );
      const { run } = await w.runs.start({ tenantId: TENANT, definition: def, input: { who: 'Ana' } });
      await settled(w, run.id);
      const [approval] = await openOf(w, run.id, 'approval');
      expect(await w.store.listChildRuns(run.id)).toHaveLength(0);
      await w.interrupts.resolve(TENANT, approval!.id, { approved: true }, 'reviewer');
      const done = await settled(w, run.id);
      expect(done.status).toBe('completed');
      expect((done.output as string).trim()).toBe('hello there');
      expect((w.model.requests[0]!.messages[0]!.parts[0] as { text: string }).text).toBe('Say hello to Ana');
    });

    test('a denied workflow tool node fails the run without starting a child', async () => {
      const w = world();
      const def = workflow([{ id: 'call', type: 'tool', tool: shoutTool, args: { word: 'hey' }, policy: { approval: 'manual' } }], null);
      const { run } = await w.runs.start({ tenantId: TENANT, definition: def, input: {} });
      await settled(w, run.id);
      const [approval] = await openOf(w, run.id, 'approval');
      await w.interrupts.resolve(TENANT, approval!.id, { approved: false, reason: 'not today' }, 'reviewer');
      const done = await settled(w, run.id);
      expect(done.status).toBe('failed');
      expect(done.error?.kind).toBe('tool_denied');
      expect(await w.store.listChildRuns(run.id)).toHaveLength(0);
    });

    test('a tool without a type is refused when the run starts', async () => {
      const w = world();
      const untyped = { name: 'read_file', inputSchema: { type: 'object' } } as never;
      await expect(w.runs.start({ tenantId: TENANT, definition: { kind: 'agent', name: 'agent', model: 'primary', tools: [untyped] }, input: 'go' })).rejects.toThrow('needs a type');
    });
  });
});

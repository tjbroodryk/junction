import { describe, expect, test } from 'bun:test';
import type { TurnContext, UIMessage } from '@junction/shared/v1';
import { mergeContext, spliceContext, systemWith } from '../../src/harness/domain/turn-context.js';
import { TENANT, readFileTool, settled, stepFrames, world } from './support.js';

const msg = (id: string, role: UIMessage['role'], text: string): UIMessage => ({ id, role, parts: [{ type: 'text', text }] });
const textOf = (message: UIMessage): string =>
  message.parts
    .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
    .map((part) => part.text)
    .join('');
const context: TurnContext = {
  system: 'Address the user by name.',
  before: [msg('facts', 'user', 'Facts: the user is called Ada.')],
  after: [msg('schema', 'user', 'Schema: table t(a int).')],
};

describe('splicing a turn context into the rendered view', () => {
  test('before goes ahead of the newest user message, after goes last, and ids are replaced', () => {
    const view = [msg('u1', 'user', 'hi'), msg('a1', 'assistant', 'hello'), msg('u2', 'user', 'more')];
    const spliced = spliceContext(view, context, 'f1');
    expect(spliced.map(textOf)).toEqual(['hi', 'hello', 'Facts: the user is called Ada.', 'more', 'Schema: table t(a int).']);
    expect(spliced.map((message) => message.id)).toEqual(['u1', 'a1', 'msg_ctx_f1_1', 'u2', 'msg_ctx_f1_2']);
  });

  test('with no user message the block goes at the end, before then after', () => {
    const view = [msg('a1', 'assistant', 'hello')];
    expect(spliceContext(view, context, 'f1').map(textOf)).toEqual(['hello', 'Facts: the user is called Ada.', 'Schema: table t(a int).']);
  });

  test('inside an agent loop the block stays at the user message, so later turns extend after it', () => {
    const view = [msg('u1', 'user', 'read a'), msg('a1', 'assistant', '[tool call and result]')];
    expect(spliceContext(view, { before: context.before }, 'f2').map(textOf)).toEqual(['Facts: the user is called Ada.', 'read a', '[tool call and result]']);
  });

  test('no context, or an empty one, leaves the view alone', () => {
    const view = [msg('u1', 'user', 'hi')];
    expect(spliceContext(view, undefined, 'f1')).toEqual(view);
    expect(spliceContext(view, {}, 'f1')).toEqual(view);
    expect(spliceContext(view, { before: [], after: [] }, 'f1')).toEqual(view);
  });

  test('the system addition follows the definition\'s after a blank line, and stands alone without one', () => {
    expect(systemWith('Be brief.', context)).toBe('Be brief.\n\nAddress the user by name.');
    expect(systemWith(undefined, context)).toBe('Address the user by name.');
    expect(systemWith('Be brief.', { system: '  ' })).toBe('Be brief.');
    expect(systemWith('Be brief.', undefined)).toBe('Be brief.');
  });

  test('two blocks merge in order', () => {
    const merged = mergeContext(context, { system: 'Also: be kind.', after: [msg('x', 'user', 'last')] });
    expect(merged?.system).toBe('Address the user by name.\n\nAlso: be kind.');
    expect(merged?.before?.map(textOf)).toEqual(['Facts: the user is called Ada.']);
    expect(merged?.after?.map(textOf)).toEqual(['Schema: table t(a int).', 'last']);
    expect(mergeContext(undefined, context)).toBe(context);
    expect(mergeContext(context, undefined)).toBe(context);
  });
});

describe('a definition\'s context on a run', () => {
  test('every turn is sent the block and the system addition; the transcript never holds them', async () => {
    const w = world([{ toolCalls: [{ toolCallId: 'c1', toolName: 'read_file', input: { path: 'a' } }] }, { text: 'done' }]);
    const { run } = await w.runs.start({
      tenantId: TENANT,
      definition: { kind: 'agent', name: 'agent', model: 'primary', system: 'Be brief.', tools: [readFileTool()], compaction: 'off', context },
      input: 'read a',
    });
    await settled(w, run.id);
    await w.interrupts.resolve(TENANT, (await w.interrupts.openUnderRoot(TENANT, run.id))[0]!.id, { outcome: 'success', output: 'x' }, 'test');
    const done = await settled(w, run.id);
    expect(done.status).toBe('completed');

    const [first, second] = w.model.requests;
    expect(first?.system).toBe('Be brief.\n\nAddress the user by name.');
    expect(first?.messages.map(textOf)).toEqual(['Facts: the user is called Ada.', 'read a', 'Schema: table t(a int).']);
    // The second turn: the block still at the user message, the tool exchange after it, the schema last.
    expect(second?.messages.map((message) => message.role)).toEqual(['user', 'user', 'assistant', 'user']);
    expect(second?.messages.map(textOf)).toEqual(['Facts: the user is called Ada.', 'read a', '', 'Schema: table t(a int).']);
    expect(second?.messages.every((message) => !['facts', 'schema'].includes(message.id))).toBe(true);

    const stored = await w.transcript.messages(done.conversationId as string);
    expect(stored.map((message) => message.role)).toEqual(['user', 'assistant', 'assistant']);
    expect(stored.map(textOf).join(' ')).not.toContain('Ada');
    const frames = await stepFrames(w, run.id);
    expect(frames.map((frame) => frame.key)).toEqual(['turn:1', 'turn:1:dispatch', 'turn:2']);
  });

  test('the extract pass keeps the block and puts its own instruction last', async () => {
    const w = world([{ text: 'not json' }, { text: '{"ok": true}' }]);
    const { run } = await w.runs.start({
      tenantId: TENANT,
      definition: { kind: 'agent', name: 'agent', model: 'primary', compaction: 'off', context, outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] } },
      input: 'go',
    });
    const done = await settled(w, run.id);
    expect(done.status).toBe('completed');
    expect((done.output as { structured: unknown }).structured).toEqual({ ok: true });
    const extract = w.model.requests[1];
    expect(extract?.messages.map(textOf).slice(-2)).toEqual(['Schema: table t(a int).', 'Prepare the finalized JSON response for the user in the specified format.']);
    expect(extract?.system).toBe('Address the user by name.');
  });

  test('a routing rule sees the prompt with the block counted', async () => {
    const plugins = { tiers: { kind: 'routing' as const, rules: [{ when: { maxPromptTokens: 100 }, model: 'cheap' }] } };
    const small = world([{ text: 'cheap' }], { plugins });
    await small.runs.start({ tenantId: TENANT, definition: { kind: 'agent', name: 'agent', model: 'primary', plugins: ['tiers'], compaction: 'off' }, input: 'hi' }).then(({ run }) => settled(small, run.id));
    expect(small.model.requests.map((request) => request.modelId)).toEqual(['cheap']);

    const big = world([{ text: 'primary' }], { plugins });
    const padded = { before: [msg('pad', 'user', 'x'.repeat(2_000))] };
    await big.runs.start({ tenantId: TENANT, definition: { kind: 'agent', name: 'agent', model: 'primary', plugins: ['tiers'], compaction: 'off', context: padded }, input: 'hi' }).then(({ run }) => settled(big, run.id));
    expect(big.model.requests.map((request) => request.modelId)).toEqual(['primary']);
  });

  test('a context with an assistant message, or a message without parts, is refused when the run starts', async () => {
    const w = world([]);
    const definition = { kind: 'agent' as const, name: 'agent', model: 'primary' };
    await expect(w.runs.start({ tenantId: TENANT, definition: { ...definition, context: { before: [msg('a', 'assistant', 'I said')] } }, input: 'x' })).rejects.toThrow('/context/before/0/role');
    await expect(w.runs.start({ tenantId: TENANT, definition: { ...definition, context: { after: [{ id: 'p', role: 'user', parts: [] }] } }, input: 'x' })).rejects.toThrow('/context/after/0/parts');
    await expect(w.runs.start({ tenantId: TENANT, definition: { ...definition, context: 'facts' as never }, input: 'x' })).rejects.toThrow('/context');
  });
});

import { describe, expect, test } from 'bun:test';
import type { UIMessage } from '@junction/shared/v1';
import { isToolUIPart } from 'ai';
import { compactionMessage, cutFor, renderForModel, resolveCompaction } from '../../src/harness/domain/compaction.js';
import { MemoryTranscriptStore } from '../../src/harness/infrastructure/memory/memory-transcript-store.js';
import { ConversationsController } from '../../src/harness/interface/conversations.controller.js';
import { DefinitionInvalid, InvariantViolation } from '../../src/kernel/index.js';
import { classify } from '../../src/harness/domain/classify-error.js';
import type { TenantContext } from '../../src/tenancy/domain/caller.js';
import { TENANT, readFileTool, settled, world, type World } from './support.js';

const text = (id: string, role: UIMessage['role'], body: string): UIMessage => ({ id, role, parts: [{ type: 'text', text: body }] }) as UIMessage;
const callIt = (id: string) => ({ toolCalls: [{ toolCallId: id, toolName: 'read_file', input: { path: id } }] });
const big = (tag: string) => `${tag}:${'x'.repeat(1_200)}`;
const firstText = (message: UIMessage | undefined) => (message?.parts.find((part) => part.type === 'text') as { text?: string } | undefined)?.text ?? '';

async function answer(w: World, runId: string, output: unknown) {
  const call = (await w.interrupts.openUnderRoot(TENANT, runId)).find((interrupt) => interrupt.kind === 'tool_call');
  await w.interrupts.resolve(TENANT, call!.id, { outcome: 'success', output }, 'test');
  return settled(w, runId);
}

describe('rendering a compacted transcript', () => {
  const a = text('a', 'user', 'first question');
  const b = text('b', 'assistant', 'first answer');
  const c = text('c', 'user', 'second question');
  const d = text('d', 'assistant', 'second answer');
  const e = text('e', 'user', 'third question');

  test('a summary stands in for everything before the kept message; nothing is removed from the transcript', () => {
    const marker = compactionMessage('m1', { strategy: 'summarize', keptFromId: 'c', compactedCount: 2, tokensBefore: 100, summary: 'S1' });
    const view = renderForModel([a, b, c, marker, d]);
    expect(view.map((message) => message.id)).toEqual(['m1', 'c', 'd']);
    expect(firstText(view[0])).toContain('S1');
    expect(view[0]?.role).toBe('user');
  });

  test('a second summary, written from a view that began with the first, replaces both', () => {
    const first = compactionMessage('m1', { strategy: 'summarize', keptFromId: 'c', compactedCount: 2, tokensBefore: 100, summary: 'S1' });
    const second = compactionMessage('m2', { strategy: 'summarize', keptFromId: 'e', compactedCount: 3, tokensBefore: 100, summary: 'S2' });
    const view = renderForModel([a, b, c, first, d, e, second]);
    expect(view.map((message) => message.id)).toEqual(['m2', 'e']);
    expect(firstText(view[0])).toContain('S2');
  });

  test('a marker whose kept message is not in view is ignored, not guessed at', () => {
    const stray = compactionMessage('m1', { strategy: 'truncate', keptFromId: 'gone', compactedCount: 2, tokensBefore: 100 });
    expect(renderForModel([a, b, stray, c]).map((message) => message.id)).toEqual(['a', 'b', 'c']);
  });

  test('the newest message is always kept, whatever keepRecent says', () => {
    expect(cutFor([a, b, c], 0)?.keptFrom.id).toBe('c');
    expect(cutFor([a], 3)).toBeNull();
  });

  test('the trigger is whichever limit the model reaches first', () => {
    expect(resolveCompaction({ strategy: 'truncate' }, 200_000).maxTokens).toBe(160_000);
    expect(resolveCompaction({ strategy: 'truncate', maxTokens: 50_000 }, 200_000).maxTokens).toBe(50_000);
    expect(resolveCompaction({ strategy: 'truncate', contextFraction: 0.5, maxTokens: 150_000 }, 200_000).maxTokens).toBe(100_000);
  });
});

describe('reading a compacted transcript from its latest cut', () => {
  const tool = (id: string): UIMessage =>
    ({ id, role: 'assistant', parts: [{ type: 'tool-read_file', toolCallId: `call_${id}`, state: 'output-available', input: {}, output: big(id) }] }) as UIMessage;

  async function conversation() {
    const store = new MemoryTranscriptStore();
    const { id } = await store.createConversation({ tenantId: TENANT });
    return { store, id };
  }

  test('reads from the message the latest summary kept, and renders exactly as the whole transcript does', async () => {
    const { store, id } = await conversation();
    await store.appendMessages(TENANT, id, [text('a', 'user', 'q1'), tool('b'), text('c', 'user', 'q2'), tool('d')]);
    await store.appendMessages(TENANT, id, [compactionMessage('m1', { strategy: 'summarize', keptFromId: 'c', compactedCount: 2, tokensBefore: 1, summary: 'S1' })]);
    await store.appendMessages(TENANT, id, [text('e', 'user', 'q3'), tool('f')]);
    // Keeps from before the summary's cut, so it is ignored either way.
    await store.appendMessages(TENANT, id, [compactionMessage('m2', { strategy: 'clear_tool_results', keptFromId: 'b', compactedCount: 1, tokensBefore: 1 })]);
    await store.appendMessages(TENANT, id, [compactionMessage('m3', { strategy: 'clear_tool_results', keptFromId: 'e', compactedCount: 2, tokensBefore: 1 })]);

    const read = await store.modelMessages(id);
    expect(read.map((message) => message.id)).toEqual(['c', 'd', 'm1', 'e', 'f', 'm2', 'm3']);
    expect(renderForModel(read)).toEqual(renderForModel(await store.messages(id)));
  });

  test('a cut whose kept message was abandoned is no cut: everything is read', async () => {
    const { store, id } = await conversation();
    await store.appendMessages(TENANT, id, [text('a', 'user', 'q1'), text('b', 'assistant', 'a1'), text('c', 'user', 'q2')]);
    await store.appendMessages(TENANT, id, [compactionMessage('m1', { strategy: 'truncate', keptFromId: 'b', compactedCount: 1, tokensBefore: 1 })]);
    await store.abandonMessage(id, 'b');
    expect((await store.modelMessages(id)).map((message) => message.id)).toEqual(['a', 'c', 'm1']);
  });

  test('renders as the whole transcript does over many compactions of every kind', async () => {
    let seed = 7;
    const random = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
      return seed / 2 ** 31;
    };
    const strategies = ['summarize', 'truncate', 'clear_tool_results'] as const;
    for (let round = 0; round < 25; round += 1) {
      const { store, id } = await conversation();
      for (let step = 0; step < 40; step += 1) {
        const view = renderForModel(await store.messages(id));
        const cut = random() < 0.25 ? cutFor(view, Math.floor(random() * 5)) : null;
        if (cut) {
          const strategy = strategies[Math.floor(random() * strategies.length)]!;
          const marker = { strategy, keptFromId: cut.keptFrom.id, compactedCount: cut.older.length, tokensBefore: 1, summary: `S${round}.${step}` };
          await store.appendMessages(TENANT, id, [compactionMessage(`m${round}_${step}`, marker)]);
        } else {
          await store.appendMessages(TENANT, id, [random() < 0.5 ? text(`u${round}_${step}`, 'user', 'q') : tool(`t${round}_${step}`)]);
        }
        expect(renderForModel(await store.modelMessages(id))).toEqual(renderForModel(await store.messages(id)));
      }
    }
  });
});

describe('compaction in a run', () => {
  const agent = { kind: 'agent' as const, name: 'agent', model: 'primary', tools: [readFileTool()] };

  test('summarize: a model writes the summary, the next turn is sent it instead of what it replaced', async () => {
    const w = world([callIt('c1'), { text: 'SUMMARY OF EARLIER' }, { text: 'done' }]);
    const { run } = await w.runs.start({
      tenantId: TENANT,
      definition: { ...agent, compaction: { kind: 'policy', policy: { strategy: 'summarize', maxTokens: 200, keepRecent: 1, instructions: 'Keep file names.' } } },
      input: { prompt: 'read everything' },
    });
    await settled(w, run.id);
    const done = await answer(w, run.id, big('c1'));
    expect(done.status).toBe('completed');

    // The summarizer was given a digest of the older messages and the policy's instructions.
    const summarizer = w.model.requests[1]!;
    expect(summarizer.system).toContain('Keep file names.');
    expect(firstText(summarizer.messages[0])).toContain('read everything');

    // Turn 2 opened with the summary, not the original prompt.
    const turn2 = w.model.requests[2]!;
    expect(firstText(turn2.messages[0])).toContain('SUMMARY OF EARLIER');
    expect(turn2.messages.some((message) => firstText(message).includes('read everything'))).toBe(false);

    // The stored transcript still has everything, plus a hidden marker.
    const stored = await w.transcript.messages(done.conversationId!);
    expect(stored.some((message) => firstText(message).includes('read everything'))).toBe(true);
    const marker = stored.find((message) => (message.metadata as { compaction?: unknown } | undefined)?.compaction);
    expect(marker?.metadata).toMatchObject({ hidden: true, compaction: { strategy: 'summarize', summary: 'SUMMARY OF EARLIER', compactedCount: 1 } });

    const frames = await w.store.listFrames(run.id);
    expect(frames.find((frame) => frame.key === 'turn:2:compact')?.output).toMatchObject({ compacted: true, compactedCount: 1 });
  });

  test('clear_tool_results: older tool outputs are blanked, without a model call', async () => {
    const w = world([callIt('c1'), { ...callIt('c2'), usage: { inputTokens: 900 } }, { text: 'done' }]);
    const { run } = await w.runs.start({
      tenantId: TENANT,
      definition: { ...agent, compaction: { kind: 'policy', policy: { strategy: 'clear_tool_results', maxTokens: 600, keepRecent: 1 } } },
      input: { prompt: 'read both' },
    });
    await settled(w, run.id);
    await answer(w, run.id, big('first'));
    const done = await answer(w, run.id, big('second'));
    expect(done.status).toBe('completed');
    expect(w.model.requests).toHaveLength(3);

    const outputs = w.model.requests[2]!.messages.flatMap((message) =>
      message.parts.filter(isToolUIPart).flatMap((part) => (part.state === 'output-available' ? [String(part.output)] : [])),
    );
    expect(outputs[0]).toContain('cleared');
    expect(outputs[1]).toContain('second:');
  });

  test('a turn reads the transcript once per step: what admission priced is what the step sends', async () => {
    const w = world([{ text: 'done' }]);
    const reads = { model: 0, all: 0 };
    const { modelMessages, messages } = w.transcript;
    w.transcript.modelMessages = (id) => {
      reads.model += 1;
      return modelMessages.call(w.transcript, id);
    };
    w.transcript.messages = (id) => {
      reads.all += 1;
      return messages.call(w.transcript, id);
    };
    const { run } = await w.runs.start({
      tenantId: TENANT,
      definition: { ...agent, compaction: { kind: 'policy', policy: { strategy: 'summarize', maxTokens: 100_000, keepRecent: 1 } } },
      input: { prompt: 'hello' },
    });
    expect((await settled(w, run.id)).status).toBe('completed');
    // The compaction check, then the turn.
    expect(reads).toEqual({ model: 2, all: 0 });
  });

  test('a small conversation is checked once and left alone; `off` is never checked', async () => {
    const w = world([{ text: 'hi' }, { text: 'hi again' }]);
    const checked = await w.runs.start({ tenantId: TENANT, definition: { kind: 'agent', name: 'agent', model: 'primary' }, input: 'hello' });
    await settled(w, checked.run.id);
    const frames = await w.store.listFrames(checked.run.id);
    expect(frames.find((frame) => frame.kind === 'agent.compact')?.output).toMatchObject({ compacted: false });

    const off = await w.runs.start({ tenantId: TENANT, definition: { kind: 'agent', name: 'agent', model: 'primary', compaction: 'off' }, input: 'hello' });
    await settled(w, off.run.id);
    expect((await w.store.listFrames(off.run.id)).some((frame) => frame.kind === 'agent.compact')).toBe(false);
  });
});

describe('a prompt the model refuses as too long', () => {
  const tooLong = { fail: { status: 400, message: 'prompt is too long: 250000 tokens > 200000 maximum' } };

  test('fails the turn once, terminally, saying how to compact', async () => {
    const w = world([tooLong]);
    const { run } = await w.runs.start({ tenantId: TENANT, definition: { kind: 'agent', name: 'agent', model: 'primary', compaction: 'off' }, input: 'hello' });
    const done = await settled(w, run.id);

    expect(done.status).toBe('failed');
    expect(done.error?.kind).toBe('context_overflow');
    expect(done.error?.message).toContain(`/v1/conversations/${done.conversationId}/compact`);
    expect(w.model.requests).toHaveLength(1);
  });

  test('is recognised when the SDK wraps the provider error, so it is not retried', () => {
    const wrapped = Object.assign(new Error('Failed after 3 attempts. Last error: prompt is too long'), {
      lastError: Object.assign(new Error('prompt is too long: 9 > 8'), { statusCode: 400 }),
    });
    expect(classify(wrapped)).toMatchObject({ kind: 'context_overflow', terminal: true });
    // A 400 that merely mentions a context is a bad request, not an overflow.
    expect(classify(Object.assign(new Error('invalid context id'), { statusCode: 400 })).kind).toBe('provider_bad_request');
  });
});

describe('compacting on demand', () => {
  async function longConversation(w: World) {
    const { id } = await w.transcript.createConversation({ tenantId: TENANT, system: null });
    await w.transcript.appendMessages(TENANT, id, [
      text('u1', 'user', big('first')),
      text('a1', 'assistant', big('answer')),
      text('u2', 'user', 'and now?'),
    ]);
    return id;
  }

  test('an agent run with compact: now compacts whatever the size, and reports before and after', async () => {
    const w = world([]);
    const conversationId = await longConversation(w);
    const { run } = await w.runs.start({
      tenantId: TENANT,
      definition: { kind: 'agent', name: 'tidy', model: 'primary', compact: 'now', compaction: { kind: 'policy', policy: { strategy: 'truncate', keepRecent: 1 } } },
      conversationId,
    });
    const done = await settled(w, run.id);

    expect(done.status).toBe('completed');
    expect(done).toMatchObject({ processKind: 'agent', processName: 'tidy' });
    expect(w.model.requests).toHaveLength(0);
    const output = done.output as { compacted: boolean; tokens: number; tokensAfter: number; compactedCount: number };
    expect(output).toMatchObject({ compacted: true, compactedCount: 2 });
    expect(output.tokensAfter).toBeLessThan(output.tokens / 4);
    expect(renderForModel(await w.transcript.messages(conversationId)).map((message) => message.id).at(-1)).toBe('u2');
  });

  test('a summary that is itself too long for the model fails as context_overflow', async () => {
    const w = world([{ fail: { status: 400, message: 'prompt is too long: 900000 tokens > 200000 maximum' } }]);
    const conversationId = await longConversation(w);
    const { run } = await w.runs.start({
      tenantId: TENANT,
      definition: { kind: 'agent', name: 'tidy', model: 'primary', compact: 'now', compaction: { kind: 'policy', policy: { strategy: 'summarize', keepRecent: 1 } } },
      conversationId,
    });
    const done = await settled(w, run.id);

    expect(done.status).toBe('failed');
    expect(done.error?.kind).toBe('context_overflow');
    expect(w.model.requests).toHaveLength(1);
  });

  test('POST /conversations/{id}/compact runs junction.compact, an agent run, to completion', async () => {
    const w = world([]);
    const conversationId = await longConversation(w);
    const controller = new ConversationsController(w.conversations, w.messages, w.approvals);
    const tenant = { kind: 'tenant', tenantId: { value: TENANT } } as TenantContext;
    let replied = false;
    const reply = controller.compact(tenant, conversationId, { model: 'primary', compaction: { kind: 'policy', policy: { strategy: 'truncate', keepRecent: 1 } } }).finally(() => {
      replied = true;
    });
    while (!replied) {
      await w.scheduler.settle();
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    expect(await reply).toMatchObject({ conversationId, compacted: true, compactedCount: 2 });
    const [run] = await w.runs.list(TENANT, { processName: 'junction.compact' });
    expect(run).toMatchObject({ processKind: 'agent', status: 'completed', conversationId });
    expect(run?.definition).toMatchObject({ kind: 'agent', name: 'junction.compact', compact: 'now' });
  });

  test('a caller may not name a process junction.*, nor compact now without a conversation', async () => {
    const w = world([]);
    const definition = { kind: 'agent' as const, name: 'junction.compact', model: 'primary', compact: 'now' as const };
    await expect(w.runs.start({ tenantId: TENANT, definition, conversationId: await longConversation(w) })).rejects.toThrow('junction.');
    await expect(w.runs.start({ tenantId: TENANT, definition: { ...definition, name: 'tidy' } })).rejects.toThrow('conversationId');
  });
});

describe('compaction policies', () => {
  test('the tenant default applies where none is given, resolved onto the run when it starts', async () => {
    const w = world([{ text: 'hi' }]);
    await w.compaction.put(TENANT, 'default', { strategy: 'truncate', keepRecent: 4, contextFraction: 0.5 });
    const { run } = await w.runs.start({ tenantId: TENANT, definition: { kind: 'agent', name: 'agent', model: 'primary' }, input: 'hello' });

    const context = (await w.catalog.require(TENANT, 'primary')).contextWindow;
    expect((run.definition as { compaction: unknown }).compaction).toEqual({
      kind: 'policy',
      policy: { strategy: 'truncate', keepRecent: 4, contextFraction: 0.5, maxTokens: Math.floor(context * 0.5) },
    });

    // Editing the policy afterwards changes later runs, not this one.
    await w.compaction.put(TENANT, 'default', { strategy: 'summarize' });
    expect(((await w.store.getRun(run.id))!.definition as { compaction: { policy: { strategy: string } } }).compaction.policy.strategy).toBe('truncate');
  });

  test('a definition names a stored policy; an unknown name or a bad policy is refused', async () => {
    const w = world([{ text: 'hi' }]);
    await w.compaction.put(TENANT, 'tight', { strategy: 'clear_tool_results', maxTokens: 10_000 });
    const named = await w.runs.start({ tenantId: TENANT, definition: { kind: 'agent', name: 'agent', model: 'primary', compaction: { kind: 'named', name: 'tight' } }, input: 'x' });
    expect((named.run.definition as { compaction: unknown }).compaction).toMatchObject({
      kind: 'policy',
      policy: { strategy: 'clear_tool_results', maxTokens: 10_000 },
    });

    await expect(
      w.runs.start({ tenantId: TENANT, definition: { kind: 'agent', name: 'agent', model: 'primary', compaction: { kind: 'named', name: 'nope' } }, input: 'x' }),
    ).rejects.toBeInstanceOf(InvariantViolation);
    await expect(
      w.runs.start({ tenantId: TENANT, definition: { kind: 'agent', name: 'agent', model: 'primary', compaction: { kind: 'policy', policy: { strategy: 'shred' } } as never }, input: 'x' }),
    ).rejects.toBeInstanceOf(DefinitionInvalid);
    // The old shape, with no `kind`, says nothing about what it is: refused.
    await expect(
      w.runs.start({ tenantId: TENANT, definition: { kind: 'agent', name: 'agent', model: 'primary', compaction: { strategy: 'truncate' } as never }, input: 'x' }),
    ).rejects.toBeInstanceOf(DefinitionInvalid);
    await expect(w.compaction.put(TENANT, 'Bad Name', { strategy: 'truncate' })).rejects.toBeInstanceOf(InvariantViolation);
  });
});

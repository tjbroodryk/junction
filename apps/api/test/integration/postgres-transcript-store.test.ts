import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import type { UIMessage } from '@junction/shared/v1';
import { PgUnitOfWork } from '../../src/database/unit-of-work.js';
import { compactionMessage, renderForModel } from '../../src/harness/domain/compaction.js';
import { closeTestPool, seedTenant, testDb, truncateAll } from '../support/database.js';
import { transcriptStore } from '../support/stores.js';

const text = (id: string, role: UIMessage['role'], body: string): UIMessage => ({ id, role, parts: [{ type: 'text', text: body }] }) as UIMessage;
const ids = (messages: UIMessage[]) => messages.map((message) => message.id);

/**
 * Against Postgres because the read is a query: the latest cut's kept
 * message is found through the conversation row and the marker's payload.
 */
describe('postgres transcript', () => {
  let tenantId: string;
  let conversationId: string;
  const store = () => transcriptStore(new PgUnitOfWork(testDb() as never));

  beforeEach(async () => {
    await truncateAll();
    tenantId = await seedTenant();
    conversationId = (await store().createConversation({ tenantId })).id;
    await store().appendMessages(tenantId, conversationId, [text('a', 'user', 'q1'), text('b', 'assistant', 'a1'), text('c', 'user', 'q2'), text('d', 'assistant', 'a2')]);
  });

  afterAll(async () => {
    await closeTestPool();
  });

  test('with no compaction, a prompt reads everything', async () => {
    expect(ids(await store().modelMessages(conversationId))).toEqual(['a', 'b', 'c', 'd']);
  });

  test('a prompt reads from the message the latest summary kept, and renders as the whole transcript does', async () => {
    await store().appendMessages(tenantId, conversationId, [compactionMessage('m1', { strategy: 'summarize', keptFromId: 'c', compactedCount: 2, tokensBefore: 1, summary: 'S1' })]);
    await store().appendMessages(tenantId, conversationId, [text('e', 'user', 'q3')]);
    // Not a cut: the summary's still where reading starts.
    await store().appendMessages(tenantId, conversationId, [compactionMessage('m2', { strategy: 'clear_tool_results', keptFromId: 'e', compactedCount: 3, tokensBefore: 1 })]);

    const read = await store().modelMessages(conversationId);
    expect(ids(read)).toEqual(['c', 'd', 'm1', 'e', 'm2']);
    expect(renderForModel(read)).toEqual(renderForModel(await store().messages(conversationId)));

    await store().appendMessages(tenantId, conversationId, [compactionMessage('m3', { strategy: 'truncate', keptFromId: 'e', compactedCount: 3, tokensBefore: 1 })]);
    expect(ids(await store().modelMessages(conversationId))).toEqual(['e', 'm2', 'm3']);
  });

  test('a cut whose kept message was abandoned is no cut: everything is read', async () => {
    await store().appendMessages(tenantId, conversationId, [compactionMessage('m1', { strategy: 'truncate', keptFromId: 'c', compactedCount: 2, tokensBefore: 1 })]);
    await store().abandonMessage(conversationId, 'c');
    expect(ids(await store().modelMessages(conversationId))).toEqual(['a', 'b', 'd', 'm1']);
  });

  test('a snapshot answers with the message\'s position, written or not', async () => {
    await store().abandonMessage(conversationId, 'd');
    const assistant = text('x', 'assistant', 'partial');
    // Positions are never reused, so the abandoned row still holds 4.
    expect(await store().snapshotAssistant(tenantId, conversationId, assistant, 1, 'streaming', null)).toBe(5);
    expect(await store().snapshotAssistant(tenantId, conversationId, { ...assistant, parts: [{ type: 'text', text: 'whole' }] }, 2, 'ready', null)).toBe(5);
    // A stale revision writes nothing and still answers.
    expect(await store().snapshotAssistant(tenantId, conversationId, assistant, 1, 'streaming', null)).toBe(5);
  });

  test('settling a turn keeps a streaming partial as cancelled and answers its open calls', async () => {
    const partial = {
      id: 'msg_turn_1',
      role: 'assistant',
      parts: [
        { type: 'text', text: 'looking' },
        { type: 'tool-read', toolCallId: 'c1', state: 'input-available', input: { path: 'a' } },
        { type: 'tool-read', toolCallId: 'c2', state: 'input-streaming' },
      ],
    } as UIMessage;
    await store().snapshotAssistant(tenantId, conversationId, partial, 1, 'streaming', null);

    await store().settleTurn(conversationId, 'msg_turn_1', 'stopped');
    const stored = await store().message(conversationId, 'msg_turn_1');
    expect(stored?.status).toBe('cancelled');
    expect(stored?.message.parts).toEqual([
      { type: 'text', text: 'looking' },
      { type: 'tool-read', toolCallId: 'c1', state: 'output-error', input: { path: 'a' }, errorText: 'stopped' },
    ] as UIMessage['parts']);
    expect(ids(await store().modelMessages(conversationId))).toContain('msg_turn_1');

    // Settled is settled: again, nothing changes, and a ready message stays ready.
    await store().settleTurn(conversationId, 'msg_turn_1', 'other');
    expect((await store().message(conversationId, 'msg_turn_1'))?.message).toEqual(stored?.message as UIMessage);
    await store().settleTurn(conversationId, 'd', 'other');
    expect((await store().message(conversationId, 'd'))?.status).toBe('ready');
  });

  test('abandoning a turn\'s partials touches only that turn\'s streaming messages', async () => {
    await store().snapshotAssistant(tenantId, conversationId, text('msg_f1_1', 'assistant', 'one'), 1, 'streaming', null);
    await store().snapshotAssistant(tenantId, conversationId, text('msg_f1_2', 'assistant', 'two'), 1, 'ready', null);
    // `_` is a LIKE wildcard: this must not match `msg_f1_`.
    await store().snapshotAssistant(tenantId, conversationId, text('msgXf1X3', 'assistant', 'three'), 1, 'streaming', null);

    await store().abandonStreaming(conversationId, 'msg_f1_');
    expect((await store().message(conversationId, 'msg_f1_1'))?.status).toBe('abandoned');
    expect((await store().message(conversationId, 'msg_f1_2'))?.status).toBe('ready');
    expect((await store().message(conversationId, 'msgXf1X3'))?.status).toBe('streaming');
  });
});

import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import type { UIMessage } from '@junction/shared/v1';
import { PgUnitOfWork } from '../../src/database/unit-of-work.js';
import type { InboxMode } from '../../src/harness/application/ports.js';
import { RunId, newIdValue } from '../../src/kernel/index.js';
import { closeTestPool, seedTenant, testDb, truncateAll } from '../support/database.js';
import { conversationInbox, harnessStore, transcriptStore } from '../support/stores.js';
import { must } from '../harness/support.js';

const user = (id: string, text: string): UIMessage => ({ id, role: 'user', parts: [{ type: 'text', text }] });

describe('postgres conversation inbox', () => {
  const uow = () => new PgUnitOfWork(testDb() as never);
  const inbox = () => conversationInbox(uow());
  const transcript = () => transcriptStore(uow());
  let tenantId: string;
  let conversationId: string;

  beforeEach(async () => {
    await truncateAll();
    tenantId = await seedTenant();
    conversationId = (await transcript().createConversation({ tenantId })).id;
  });
  afterAll(closeTestPool);

  const send = (key: string, mode: InboxMode = 'queue') =>
    inbox().add({ id: newIdValue('inm'), tenantId, conversationId, mode, key, message: user(key, key), fromRunId: null });

  test('sends take the conversation\'s seqs in order, and the row counts what waits', async () => {
    const a = must(await send('a'));
    const b = must(await send('b', 'steer'));
    expect([a.message.seq, b.message.seq]).toEqual([1, 2]);
    expect(await transcript().conversationForRun(tenantId, conversationId)).toMatchObject({ inboxSeq: 2, inboxPending: 2 });
    expect(await inbox().lockPending(conversationId)).toBe(2);
  });

  test('a key sent again is the first send, counted once', async () => {
    const first = must(await send('a'));
    const again = must(await send('a'));
    expect(again).toMatchObject({ created: false, message: { id: first.message.id } });
    expect((await transcript().conversationForRun(tenantId, conversationId))?.inboxPending).toBe(1);
  });

  test('no such conversation is null', async () => {
    expect(await inbox().add({ id: newIdValue('inm'), tenantId, conversationId: 'conv_nope', mode: 'queue', key: 'k', message: user('k', 'k'), fromRunId: null })).toBeNull();
  });

  test('a claim takes steered messages up to its seq, all with `all`, and a retry of its frame finds them again', async () => {
    await send('q1');
    await send('s2', 'steer');
    await send('s3', 'steer');

    const claimed = await inbox().claim(conversationId, 'frm_1', 2, false);
    expect(claimed.map((message) => message.key)).toEqual(['s2']);
    expect((await inbox().claim(conversationId, 'frm_1', 2, false)).map((message) => message.key)).toEqual(['s2']);
    expect((await transcript().conversationForRun(tenantId, conversationId))?.inboxPending).toBe(2);

    expect((await inbox().claim(conversationId, 'frm_2', 3, true)).map((message) => message.key)).toEqual(['q1', 's3']);
    expect(await inbox().pending(conversationId)).toEqual([]);
    expect(await inbox().lockPending(conversationId)).toBe(0);
  });

  test('taking back works until delivery, and drop deletes everything waiting', async () => {
    const a = must(await send('a'));
    const b = must(await send('b', 'steer'));
    await send('c');
    await inbox().claim(conversationId, 'frm_1', 2, false);

    expect(await inbox().remove(conversationId, a.message.id)).toBe('removed');
    expect(await inbox().remove(conversationId, b.message.id)).toBe('delivered');
    expect(await inbox().remove(conversationId, 'inm_nope')).toBeNull();
    expect(await inbox().drop(conversationId)).toBe(1);
    expect((await transcript().conversationForRun(tenantId, conversationId))?.inboxPending).toBe(0);
  });

  test('a run is told of a send only while it goes, its seqs only ever raised', async () => {
    const store = harnessStore(uow());
    const { run } = await store.createRun({ id: RunId.create().value, tenantId, processKind: 'agent', processName: 'a', definition: { kind: 'agent', name: 'a', model: 'm' }, input: null, conversationId });
    expect(await store.noteSent(run.id, { inboxSeq: 3 })).toMatchObject({ inboxSeq: 3, queuedSeq: 0, followUpRunId: null });
    expect(await store.noteSent(run.id, { inboxSeq: 2, queuedSeq: 4, followUpRunId: 'run_a' })).toMatchObject({ inboxSeq: 3, queuedSeq: 4, followUpRunId: 'run_a' });
    expect((await store.noteSent(run.id, { followUpRunId: 'run_b' }))?.followUpRunId).toBe('run_a');
    // What planning reads has them too.
    expect((await store.loadRunForPlanning(run.id))?.run).toMatchObject({ inboxSeq: 3, queuedSeq: 4, followUpRunId: 'run_a' });

    await store.updateRun(run.id, { status: 'completed' });
    expect(await store.noteSent(run.id, { queuedSeq: 9 })).toBeNull();
  });
});

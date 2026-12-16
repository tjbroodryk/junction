import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { ConversationRepository } from '../../src/conversations/infrastructure/postgres/conversation.repository.js';
import { PgUnitOfWork } from '../../src/database/unit-of-work.js';
import { ConversationId, TenantId } from '../../src/kernel/index.js';
import { closeTestPool, seedTenant, testDb, truncateAll } from '../support/database.js';

/**
 * Against Postgres because the property is Postgres': the unique index on
 * `(tenant_id, external_id)` is partial, and an `ON CONFLICT` that does not
 * repeat its predicate is refused outright — every agent run creates a
 * conversation through here.
 */
describe('conversation repository', () => {
  let tenantId: TenantId;
  const repository = () => new ConversationRepository(new PgUnitOfWork(testDb() as never));
  const fresh = (externalId: string | null) => ({ tenantId, externalId, defaultModelId: null, system: null, metadata: {} });

  beforeEach(async () => {
    await truncateAll();
    tenantId = TenantId.from(await seedTenant());
  });

  afterAll(async () => {
    await closeTestPool();
  });

  test('without an external id, every create is a new conversation', async () => {
    const first = await repository().create(fresh(null));
    const second = await repository().create(fresh(null));
    expect(first.id).not.toBe(second.id);
  });

  test('with one, a second create returns the first', async () => {
    const first = await repository().create(fresh('crm-42'));
    const again = await repository().create(fresh('crm-42'));
    expect(again.id).toBe(first.id);
  });

  test('racing creates on one external id make one conversation, and the id is held even once its row has gone', async () => {
    const raced = await Promise.all(Array.from({ length: 6 }, () => repository().create(fresh('crm-race'))));
    expect(new Set(raced.map((row) => row.id)).size).toBe(1);
    await testDb().execute(sql`DELETE FROM conversation WHERE id = ${raced[0]!.id}`);
    expect(await repository().idForExternalId(tenantId, 'crm-race')).toBe(raced[0]!.id);
  });

  test('a message id is the caller\'s own in each conversation, so two conversations can both use it', async () => {
    const other = TenantId.from(await seedTenant('ten_other000000000000000'));
    const mine = await repository().create(fresh(null));
    const theirs = await repository().create({ ...fresh(null), tenantId: other });
    const hello = { id: 'u1', role: 'user' as const, parts: [{ type: 'text' as const, text: 'hello' }] };
    await repository().appendMessages(tenantId, ConversationId.from(mine.id), [hello]);
    await repository().appendMessages(other, ConversationId.from(theirs.id), [{ ...hello, parts: [{ type: 'text', text: 'hi' }] }]);
    expect((await repository().messagesFor(ConversationId.from(mine.id)))[0]?.parts).toEqual([{ type: 'text', text: 'hello' }]);
    expect((await repository().messagesFor(ConversationId.from(theirs.id)))[0]?.parts).toEqual([{ type: 'text', text: 'hi' }]);
  });
});

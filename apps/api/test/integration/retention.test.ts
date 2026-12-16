import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { PgUnitOfWork } from '../../src/database/unit-of-work.js';
import { PostgresEventBus } from '../../src/event-bus/infrastructure/postgres/postgres-event-bus.js';
import { PostgresResourceQueueStore } from '../../src/harness/infrastructure/postgres/postgres-resource-queue-store.js';
import { TEST_URL, closeTestPool, seedTenant, testDb, testLimiter, truncateAll } from '../support/database.js';

/** What the sweeper and the bus forget, and what they must not. */
describe('retention', () => {
  let tenantId: string;
  const ids = async (query: ReturnType<typeof sql>) => (await testDb().execute<{ id: string }>(query)).rows.map((row) => row.id).sort();

  beforeEach(async () => {
    await truncateAll();
    tenantId = await seedTenant();
  });
  afterAll(closeTestPool);

  test('settled reservations go after the cut, oldest first; open ones never', async () => {
    const reservation = (id: string, settled: string | null) => sql`
      INSERT INTO rate_limit_reservation (id, tenant_id, taken, surface, lease_until, settled_at)
      VALUES (${id}, ${tenantId}, '{}'::jsonb, 'llm', now() + interval '1 hour', ${settled}::timestamptz)
    `;
    await testDb().execute(reservation('res_old', new Date(Date.now() - 10 * 86_400_000).toISOString()));
    await testDb().execute(reservation('res_older', new Date(Date.now() - 20 * 86_400_000).toISOString()));
    await testDb().execute(reservation('res_recent', new Date().toISOString()));
    await testDb().execute(reservation('res_open', null));
    const limiter = testLimiter({ reservationLeaseMs: 60_000 });
    const cut = new Date(Date.now() - 7 * 86_400_000);

    expect(await limiter.pruneSettled(cut, 1)).toBe(1);
    expect(await ids(sql`SELECT id FROM rate_limit_reservation`)).toEqual(['res_old', 'res_open', 'res_recent']);
    expect(await limiter.pruneSettled(cut, 10)).toBe(1);
    expect(await ids(sql`SELECT id FROM rate_limit_reservation`)).toEqual(['res_open', 'res_recent']);
  });

  test('an idle queue key goes, with its tags; one waited on, leased, booked or recently used stays', async () => {
    const key = (name: string, extra = sql``) => sql`
      INSERT INTO resource_queue (resource_key, updated_at) VALUES (${name}, now() - interval '2 hours')
      ON CONFLICT (resource_key) DO NOTHING
    `.append(extra);
    for (const name of ['idle', 'waited', 'leased', 'booked', 'fresh']) await testDb().execute(key(name));
    await testDb().execute(sql`INSERT INTO resource_share (resource_key, tenant_id, finish_tag) VALUES ('idle', ${tenantId}, 5)`);
    await testDb().execute(sql`UPDATE resource_queue SET lease_until = now() + interval '1 minute' WHERE resource_key = 'leased'`);
    await testDb().execute(sql`UPDATE resource_queue SET next_drain_at = now() + interval '1 minute' WHERE resource_key = 'booked'`);
    await testDb().execute(sql`UPDATE resource_queue SET updated_at = now() WHERE resource_key = 'fresh'`);
    await testDb().execute(sql`
      INSERT INTO run (id, tenant_id, process_kind, process_name, status, root_run_id, definition_hash) VALUES ('run_w', ${tenantId}, 'agent', 'agent', 'waiting', 'run_w', 'none');
    `);
    await testDb().execute(sql`
      INSERT INTO interrupt (id, run_id, root_run_id, tenant_id, kind, key, status, payload)
      VALUES ('int_w', 'run_w', 'run_w', ${tenantId}, 'resource', 'resource:w', 'open', '{"resourceKey": "waited"}'::jsonb)
    `);

    const queue = new PostgresResourceQueueStore(new PgUnitOfWork(testDb() as never));
    expect(await queue.pruneIdle(new Date(Date.now() - 60 * 60_000), 100)).toBe(1);
    expect(await ids(sql`SELECT resource_key AS id FROM resource_queue`)).toEqual(['booked', 'fresh', 'leased', 'waited']);
    expect(await ids(sql`SELECT tenant_id AS id FROM resource_share`)).toEqual([]);
  });

  test('a dead letter goes after its retention, and its event with it', async () => {
    const bus = new PostgresEventBus(testDb() as never, TEST_URL, { retentionMs: 0, deadRetentionMs: 60_000 });
    await testDb().execute(sql`INSERT INTO event_subscription (name, topics, pattern) VALUES ('billing', ARRAY['run.*'], '^run\\.[^.]+$')`);
    for (const [id, given] of [
      ['evt_old', '2 minutes'],
      ['evt_new', '1 second'],
    ] as const) {
      await testDb().execute(sql`
        WITH e AS (
          INSERT INTO event (id, type, tenant_id, payload, occurred_at, created_at)
          VALUES (${id}, 'run.completed', ${tenantId}, '{}'::jsonb, now(), now() - interval '1 day')
          RETURNING seq
        )
        INSERT INTO event_delivery (subscription, event_seq, status, available_at)
        SELECT 'billing', seq, 'dead', now() - ${given}::interval FROM e
      `);
    }

    await bus.prune();
    expect(await ids(sql`SELECT id FROM event`)).toEqual(['evt_new']);
  });
});

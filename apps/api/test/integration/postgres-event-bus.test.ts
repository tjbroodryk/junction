import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { AfterCommitPublisher, PublishedEvents } from '../../src/event-bus/application/event-bus.js';
import { topicMatcher, topicRegex } from '../../src/event-bus/domain/bus-event.js';
import { PostgresEventBus } from '../../src/event-bus/infrastructure/postgres/postgres-event-bus.js';
import { PgUnitOfWork } from '../../src/database/unit-of-work.js';
import { eventBusContract, eventually } from '../event-bus/event-bus-contract.js';
import { closeTestPool, TEST_URL, testDb, truncateAll } from '../support/database.js';

const TENANT = 'ten_test0000000000000000';

function pod(): PostgresEventBus {
  return new PostgresEventBus(testDb() as never, TEST_URL, { pollMs: 200 });
}

eventBusContract('postgres', async () => {
  await truncateAll();
  const a = pod();
  const b = pod();
  return { a, b, close: async () => void (await Promise.all([a.stop(), b.stop()])) };
});

describe('postgres event bus', () => {
  beforeEach(async () => {
    await truncateAll();
  });

  afterAll(async () => {
    await closeTestPool();
  });

  test('the regex Postgres matches with routes the same as the one JavaScript does', async () => {
    const patterns = ['run.*', 'run.#', '#.failed', 'run.#.done', '*.*', 'stream-x.*'];
    const types = ['run', 'run.completed', 'run.a.b.done', 'failed', 'step.llm.failed', 'run.done', 'stream-x.y', 'a.b'];
    for (const pattern of patterns) {
      const result = await testDb().execute<{ type: string; hit: boolean }>(sql`
        SELECT t AS type, ('.' || t) ~ ${topicRegex([pattern])} AS hit
        FROM unnest(${`{${types.join(',')}}`}::text[]) AS t
      `);
      const js = topicMatcher([pattern]);
      for (const row of result.rows) expect([pattern, row.type, row.hit]).toEqual([pattern, row.type, js(row.type)]);
    }
  });

  test('a listener cut off and back tells broadcast subscribers they may have missed something', async () => {
    const bus = new PostgresEventBus(testDb() as never, TEST_URL, { pollMs: 100 });
    let resynced = 0;
    bus.subscribe({
      name: 'watcher',
      topics: ['run.*'],
      delivery: 'broadcast',
      handle: () => {},
      resync: () => {
        resynced += 1;
      },
    });
    await bus.start();
    try {
      // Connecting the first time is not a gap.
      expect(resynced).toBe(0);
      await testDb().execute(sql`
        SELECT pg_terminate_backend(pid) FROM pg_stat_activity
        WHERE datname = current_database() AND query LIKE 'LISTEN junction_signal_to%'
      `);
      await eventually(() => expect(resynced).toBe(1), 10_000);
    } finally {
      await bus.stop();
    }
  });

  test('broadcast listeners get each event whole, and one too big to send whole is read from the log', async () => {
    const bus = pod();
    const heard: { type: string; size: number }[] = [];
    bus.subscribe({ name: 'listen', topics: ['run.*'], delivery: 'broadcast', handle: (event) => void heard.push({ type: event.type, size: JSON.stringify(event.payload).length }) });
    await bus.start();
    try {
      await bus.publish([
        { type: 'run.small', tenantId: TENANT, key: 'r', payload: { a: 1 } },
        { type: 'run.big', tenantId: TENANT, key: 'r', payload: { blob: 'x'.repeat(20_000) } },
      ]);
      await eventually(() => expect(heard.map((entry) => entry.type).sort()).toEqual(['run.big', 'run.small']), 5_000);
      expect(heard.find((entry) => entry.type === 'run.big')?.size).toBeGreaterThan(20_000);
    } finally {
      await bus.stop();
    }
  });

  test('a dead delivery stays, with its error, and keeps its event from being pruned', async () => {
    const bus = new PostgresEventBus(testDb() as never, TEST_URL, { pollMs: 100, retentionMs: 0 });
    let attempts = 0;
    bus.subscribe({
      name: 'doomed',
      topics: ['run.*'],
      delivery: 'group',
      maxAttempts: 1,
      handle: () => {
        attempts += 1;
        throw new Error('boom');
      },
    });
    await bus.start();
    try {
      await bus.publish([{ type: 'run.failed', tenantId: TENANT, key: 'r', payload: {} }]);
      await bus.publish([{ type: 'interrupt.opened', tenantId: TENANT, key: 'r', payload: {} }]);
      await eventually(async () => {
        const rows = await testDb().execute<{ status: string; last_error: string }>(sql`SELECT status, last_error FROM event_delivery`);
        expect(rows.rows).toEqual([{ status: 'dead', last_error: 'Error: boom' }]);
      }, 5_000);
      expect(attempts).toBe(1);

      // The unmatched event is owed to nobody and goes; the dead one stays.
      expect(await bus.prune()).toBe(1);
      const left = await testDb().execute<{ type: string }>(sql`SELECT type FROM event`);
      expect(left.rows.map((row) => row.type)).toEqual(['run.failed']);
    } finally {
      await bus.stop();
    }
  });

  test('a delivery whose pod died mid-handler goes to another pod when the lease lapses', async () => {
    const dying = new PostgresEventBus(testDb() as never, TEST_URL, { pollMs: 100, leaseMs: 300 });
    const healthy = new PostgresEventBus(testDb() as never, TEST_URL, { pollMs: 100, leaseMs: 300 });
    const handledBy: string[] = [];
    dying.subscribe({
      name: 'work',
      topics: ['run.*'],
      delivery: 'group',
      // Never settles: the pod "dies" holding the claim.
      handle: () => new Promise<void>(() => handledBy.push('dying')),
    });
    await dying.start();
    try {
      await dying.publish([{ type: 'run.completed', tenantId: TENANT, key: 'r', payload: {} }]);
      await eventually(() => expect(handledBy).toEqual(['dying']), 5_000);

      healthy.subscribe({ name: 'work', topics: ['run.*'], delivery: 'group', handle: () => void handledBy.push('healthy') });
      await healthy.start();
      await eventually(() => expect(handledBy).toEqual(['dying', 'healthy']), 5_000);
    } finally {
      await Promise.all([healthy.stop(), dying.stop()]);
    }
  }, 15_000);

  test('published after commit: a rolled-back transaction publishes nothing', async () => {
    const bus = pod();
    const heard: string[] = [];
    bus.subscribe({ name: 'listen', topics: ['#'], delivery: 'broadcast', handle: (event) => void heard.push(event.type) });
    await bus.start();
    const uow = new PgUnitOfWork(testDb() as never);
    const publisher = new AfterCommitPublisher(uow, bus, new PublishedEvents());
    try {
      await uow
        .run(async () => {
          await publisher.publish([{ type: 'run.rolled_back', tenantId: TENANT, key: 'r', payload: {} }]);
          throw new Error('abort');
        })
        .catch(() => undefined);
      await uow.run(async () => {
        await publisher.publish([{ type: 'run.committed', tenantId: TENANT, key: 'r', payload: {} }]);
        // Inside the transaction, nothing has gone yet.
        const inside = await testDb().execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM event`);
        expect(inside.rows[0]?.n).toBe(0);
      });
      await eventually(() => expect(heard).toEqual(['run.committed']), 5_000);
    } finally {
      await bus.stop();
    }
  });
});

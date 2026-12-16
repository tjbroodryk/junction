import { afterAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import type { BusEvent } from '../../src/event-bus/domain/bus-event.js';
import { PolledEventBus } from '../../src/event-bus/infrastructure/postgres/polled-event-bus.js';
import { eventBusContract, eventually } from '../event-bus/event-bus-contract.js';
import { closeTestPool, testDb, truncateAll } from '../support/database.js';

const TENANT = 'ten_test0000000000000000';

eventBusContract('postgres-poll', async () => {
  await truncateAll();
  const a = new PolledEventBus(testDb() as never);
  const b = new PolledEventBus(testDb() as never);
  return { a, b, close: async () => void (await Promise.all([a.stop(), b.stop()])) };
});

describe('the polled bus', () => {
  afterAll(closeTestPool);

  test('another pod hears a publish, a signal and an addressed signal from its poll alone, its groups kicked by it', async () => {
    await truncateAll();
    // The groups' own poll a minute off: only the bus's poll can be what delivers.
    const a = new PolledEventBus(testDb() as never, { pollMs: 60_000, maxPollMs: 200 });
    const b = new PolledEventBus(testDb() as never, { pollMs: 60_000, maxPollMs: 200 });
    const grouped: string[] = [];
    const heard: BusEvent[] = [];
    b.subscribe({ name: 'billing', delivery: 'group', topics: ['run.*'], handle: async (event) => void grouped.push(event.id) });
    b.subscribe({ name: 'watch', delivery: 'broadcast', topics: ['run.*', 'chunk.*'], handle: async (event) => void heard.push(event) });
    await a.start();
    await b.start();
    try {
      await a.publish([{ id: 'evt_1', type: 'run.completed', tenantId: TENANT, key: 'run_1', payload: { n: 1 } }]);
      await a.signal([{ id: 'sig_1', type: 'chunk.landed', tenantId: TENANT, key: 'run_1', payload: {} }]);
      await a.signalTo([
        { podId: b.podId, events: [{ id: 'sig_b', type: 'chunk.landed', tenantId: TENANT, key: 'run_1', payload: {} }] },
        { podId: a.podId, events: [{ id: 'sig_a', type: 'chunk.landed', tenantId: TENANT, key: 'run_1', payload: {} }] },
      ]);
      await eventually(() => expect(grouped).toEqual(['evt_1']), 3_000);
      await eventually(() => expect(heard.map((event) => event.id).sort()).toEqual(['evt_1', 'sig_1', 'sig_b']), 3_000);
      expect(heard.find((event) => event.id === 'evt_1')?.payload).toEqual({ n: 1 });
      expect(heard.find((event) => event.id === 'evt_1')?.occurredAt).toBeInstanceOf(Date);
    } finally {
      await Promise.all([a.stop(), b.stop()]);
    }
  });

  test('a row committed after a later one is still delivered, once', async () => {
    await truncateAll();
    const b = new PolledEventBus(testDb() as never, { maxPollMs: 100 });
    const heard: string[] = [];
    b.subscribe({ name: 'watch', delivery: 'broadcast', topics: ['run.*'], handle: async (event) => void heard.push(event.id) });
    await b.start();
    const slow = await testDb().$client.connect();
    try {
      // The slow one takes its seq first and commits last.
      await slow.query('BEGIN');
      await slow.query(`INSERT INTO event (id, type, tenant_id, payload, occurred_at) VALUES ('evt_slow', 'run.completed', '${TENANT}', '{}', now())`);
      await testDb().execute(sql`INSERT INTO event (id, type, tenant_id, payload, occurred_at) VALUES ('evt_fast', 'run.completed', ${TENANT}, '{}', now())`);
      await eventually(() => expect(heard).toEqual(['evt_fast']), 2_000);
      await slow.query('COMMIT');
      await eventually(() => expect(heard).toEqual(['evt_fast', 'evt_slow']), 1_500);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(heard).toEqual(['evt_fast', 'evt_slow']);
    } finally {
      slow.release();
      await b.stop();
    }
  });
});

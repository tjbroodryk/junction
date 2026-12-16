/**
 * How long an event and a wake take from one pod to another, polled through
 * the pooler against LISTEN straight to Postgres. Two pods in one process,
 * each with its own pool. "busy" sends one every 50ms, so polls stay at
 * their shortest; "idle" waits 5s between sends, past the longest poll.
 *
 *   TEST_POOLED_DATABASE_URL=… TEST_DATABASE_URL=… bun test/pooled/latency.ts
 */
import { drizzle } from 'drizzle-orm/node-postgres';
import { databasePool } from '../../src/database/database.module.js';
import * as schema from '../../src/database/schema.js';
import type { EventBus } from '../../src/event-bus/application/event-bus.js';
import { PolledEventBus } from '../../src/event-bus/infrastructure/postgres/polled-event-bus.js';
import { PostgresEventBus } from '../../src/event-bus/infrastructure/postgres/postgres-event-bus.js';
import type { WakeStore } from '../../src/harness/application/wake-dispatcher.js';
import { PolledWakeStore } from '../../src/harness/infrastructure/postgres/polled-wake-store.js';
import { PostgresWakeStore } from '../../src/harness/infrastructure/postgres/postgres-wake-store.js';
import { POOLED_URL } from './support.js';

const DIRECT_URL = process.env.TEST_DATABASE_URL ?? '';
const TENANT = 'ten_test0000000000000000';
const BUSY = { samples: 200, gapMs: 50 };
const IDLE = { samples: 25, gapMs: 5_000 };

function db(url: string, pooler: 'none' | 'transaction') {
  const pool = databasePool(url, { max: 4, synchronousCommit: 'off', pooler });
  return { db: drizzle(pool, { schema }), pool };
}

function percentiles(ms: number[]): string {
  const sorted = [...ms].sort((a, b) => a - b);
  const at = (p: number) => sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]?.toFixed(0);
  return `p50 ${at(50)}ms  p99 ${at(99)}ms  max ${sorted.at(-1)?.toFixed(0)}ms  (n=${sorted.length})`;
}

async function events(name: string, make: () => EventBus, load: typeof BUSY): Promise<void> {
  const a = make();
  const b = make();
  const sent = new Map<string, number>();
  const took: number[] = [];
  b.subscribe({
    name: `latency-${crypto.randomUUID().slice(0, 8)}`,
    delivery: 'broadcast',
    topics: ['latency.*'],
    handle: async (event) => {
      const at = sent.get(event.id);
      if (at !== undefined) {
        took.push(performance.now() - at);
      }
    },
  });
  await a.start();
  await b.start();
  await new Promise((resolve) => setTimeout(resolve, 500));
  for (let i = 0; i < load.samples; i += 1) {
    const id = `evt_lat_${crypto.randomUUID()}`;
    sent.set(id, performance.now());
    await a.publish([{ id, type: 'latency.ping', tenantId: TENANT, key: null, payload: {} }]);
    await new Promise((resolve) => setTimeout(resolve, load.gapMs));
  }
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  await Promise.all([a.stop(), b.stop()]);
  console.log(`event  ${name.padEnd(28)} ${percentiles(took)}`);
}

async function wakes(name: string, make: () => WakeStore & { onModuleDestroy?: () => Promise<void> }, load: typeof BUSY): Promise<void> {
  const waiter = make();
  const adder = make();
  const added = new Map<string, number>();
  const took: number[] = [];
  let running = true;
  // The dispatcher's loop, as `WakeDispatcher.start` runs it: take what is due, then wait for a change.
  const dispatcher = (async () => {
    while (running) {
      for (const wake of await waiter.takeDue(new Date(), 50, 60_000)) {
        const at = wake.target.kind === 'advance' ? added.get(wake.target.runId) : undefined;
        if (at !== undefined) {
          took.push(performance.now() - at);
        }
        await waiter.sent(wake.id);
      }
      await waiter.waitForChange(1_000);
    }
  })();
  for (let i = 0; i < load.samples; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, load.gapMs));
    const runId = `run_${crypto.randomUUID()}`;
    added.set(runId, performance.now());
    await adder.add({ target: { kind: 'advance', runId }, dueAt: new Date(), dedupeKey: null });
  }
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  running = false;
  await dispatcher;
  await waiter.onModuleDestroy?.();
  await adder.onModuleDestroy?.();
  console.log(`wake   ${name.padEnd(28)} ${percentiles(took)}`);
}

async function main(): Promise<void> {
  if (!POOLED_URL || !DIRECT_URL) {
    throw new Error('needs TEST_POOLED_DATABASE_URL and TEST_DATABASE_URL');
  }
  const pooled = db(POOLED_URL, 'transaction');
  const direct = db(DIRECT_URL, 'none');
  console.log('polled: minPollMs 100, maxPollMs 1000; busy = one every 50ms, idle = one every 5s');
  for (const [label, load] of [['busy', BUSY], ['idle', IDLE]] as const) {
    await events(`polled via pgbouncer, ${label}`, () => new PolledEventBus(pooled.db), load);
    await events(`LISTEN direct, ${label}`, () => new PostgresEventBus(direct.db, DIRECT_URL), load);
    await wakes(`polled via pgbouncer, ${label}`, () => new PolledWakeStore(pooled.db, { minPollMs: 100, maxPollMs: 1_000 }), load);
    await wakes(`LISTEN direct, ${label}`, () => new PostgresWakeStore(direct.db, DIRECT_URL), load);
  }
  await pooled.pool.end();
  await direct.pool.end();
}

void main().then(
  () => process.exit(0),
  (error: unknown) => {
    console.error(error);
    process.exit(1);
  },
);

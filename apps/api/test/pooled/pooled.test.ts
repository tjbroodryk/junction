import { afterAll, describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';
import type { BusEvent } from '../../src/event-bus/domain/bus-event.js';
import type { EventBus } from '../../src/event-bus/application/event-bus.js';
import { PolledEventBus } from '../../src/event-bus/infrastructure/postgres/polled-event-bus.js';
import { PostgresEventBus } from '../../src/event-bus/infrastructure/postgres/postgres-event-bus.js';
import type { PodLiveness, RegisteredPod } from '../../src/harness/application/liveness.js';
import type { WakeStore } from '../../src/harness/application/wake-dispatcher.js';
import { PolledWakeStore } from '../../src/harness/infrastructure/postgres/polled-wake-store.js';
import { PostgresHeartbeatLiveness } from '../../src/harness/infrastructure/postgres/postgres-heartbeat-liveness.js';
import { PostgresPodLiveness } from '../../src/harness/infrastructure/postgres/postgres-pod-liveness.js';
import { PostgresWakeStore } from '../../src/harness/infrastructure/postgres/postgres-wake-store.js';
import { newPodId } from '../../src/kernel/index.js';
import { truncateAll } from '../support/database.js';
import { POOLED_TTL_MS, POOLED_URL, pooledDb } from './support.js';

/**
 * The session-holding adapters against their replacements, through a
 * transaction-mode pooler. Each old adapter's case is `test.failing`: it is
 * expected to fail here, and these tests are what say it does. PgBouncer
 * breaks what RDS Proxy would pin, so a pass here means "holds no session",
 * not "pins nothing"; docs/rds-proxy.md has what checks the second.
 */
const TENANT = 'ten_test0000000000000000';
const { db, pool } = pooledDb();
const noEvents = { departed: () => undefined, lost: () => undefined, restored: () => undefined };

afterAll(async () => {
  await pool.end();
});

describe.skipIf(!POOLED_URL)('through a transaction-mode pooler', () => {
  // A crash: the victim is a process of its own, SIGKILLed. Noticed within the TTL and a check.
  const liveness = async (kind: 'postgres' | 'heartbeat', watcher: PodLiveness) => {
    await truncateAll();
    await watcher.start(newPodId(), noEvents);
    const victimId = newPodId();
    const victim = Bun.spawn(['bun', resolve(__dirname, 'liveness-victim.ts'), kind, victimId], { stdout: 'pipe', stderr: 'inherit', env: process.env });
    try {
      const meta = JSON.parse(await firstLine(victim.stdout)) as Record<string, unknown>;
      const registration: RegisteredPod = { id: victimId, liveness: watcher.kind, meta, registeredAt: new Date() };
      expect(await watcher.departed([registration])).toEqual([]);
      victim.kill('SIGKILL');
      const killed = Date.now();
      let gone: string[] = [];
      while (gone.length === 0 && Date.now() - killed < POOLED_TTL_MS * 3) {
        await sleep(250);
        gone = await watcher.departed([registration]);
      }
      expect(gone).toEqual([victimId]);
      expect(Date.now() - killed).toBeLessThan(POOLED_TTL_MS + 1_000);
    } finally {
      victim.kill('SIGKILL');
      await watcher.stop();
    }
  };

  test.failing('postgres liveness (a session lock) notices a killed pod', () => liveness('postgres', new PostgresPodLiveness(POOLED_URL, db)), 15_000);
  test('heartbeat liveness notices a killed pod within its TTL', () => liveness('heartbeat', new PostgresHeartbeatLiveness(db, { ttlMs: POOLED_TTL_MS })), 15_000);

  const wakes = async (make: () => WakeStore & { onModuleDestroy?: () => Promise<void> }) => {
    await truncateAll();
    const waiter = make();
    const adder = make();
    try {
      await waiter.waitForChange(200);
      for (let i = 0; i < 5; i += 1) {
        await waiter.takeDue(new Date(), 10, 1_000);
      }
      const waiting = waiter.waitForChange(5_000);
      const added = Date.now();
      await adder.add({ target: { kind: 'advance', runId: 'run_1' }, dueAt: new Date(), dedupeKey: null });
      await waiting;
      expect(Date.now() - added).toBeLessThan(1_500);
    } finally {
      await waiter.onModuleDestroy?.();
      await adder.onModuleDestroy?.();
    }
  };

  test.failing("the LISTEN wake store wakes a dispatcher on another pod's wake", () => wakes(() => new PostgresWakeStore(db, POOLED_URL)), 15_000);
  test("the polled wake store wakes a dispatcher on another pod's wake", () => wakes(() => new PolledWakeStore(db, { minPollMs: 100, maxPollMs: 1_000 })), 15_000);

  const events = async (make: () => EventBus) => {
    await truncateAll();
    const a = make();
    const b = make();
    const grouped: string[] = [];
    const heard: BusEvent[] = [];
    b.subscribe({ name: 'billing', delivery: 'group', topics: ['run.*'], handle: async (event) => void grouped.push(event.id) });
    b.subscribe({ name: 'watch', delivery: 'broadcast', topics: ['run.*'], handle: async (event) => void heard.push(event) });
    await a.start();
    await b.start();
    try {
      await sleep(300);
      await a.publish([{ id: 'evt_1', type: 'run.completed', tenantId: TENANT, key: 'run_1', payload: {} }]);
      const until = Date.now() + 1_500;
      while ((grouped.length === 0 || heard.length === 0) && Date.now() < until) {
        await sleep(50);
      }
      expect(grouped).toEqual(['evt_1']);
      expect(heard.map((event) => event.id)).toEqual(['evt_1']);
    } finally {
      await Promise.all([a.stop(), b.stop()]);
    }
  };

  // The groups' own safety-net poll a minute off, so only the bus can be what delivers.
  test.failing('the LISTEN bus delivers to another pod', () => events(() => new PostgresEventBus(db, POOLED_URL, { pollMs: 60_000 })), 15_000);
  test('the polled bus delivers to another pod, with no LISTEN', () => events(() => new PolledEventBus(db, { pollMs: 60_000 })), 15_000);
});

async function firstLine(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  let text = '';
  while (!text.includes('\n')) {
    const { value, done } = await reader.read();
    if (done) {
      break;
    }
    text += new TextDecoder().decode(value);
  }
  reader.releaseLock();
  return text.split('\n')[0] ?? '';
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

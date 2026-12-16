import { afterEach, describe, expect, test } from 'bun:test';
import type { EventBus, Subscription } from '../../src/event-bus/application/event-bus.js';
import type { BusEvent } from '../../src/event-bus/domain/bus-event.js';

/**
 * Two pods' worth of bus. For a broker they are two connections to it; in
 * memory they are the same object, which is what "one pod" means.
 */
export interface Pods {
  a: EventBus;
  b: EventBus;
  close(): Promise<void>;
}

const TENANT = 'ten_test0000000000000000';

/**
 * What every transport promises, run against each of them. A subscription
 * has to mean the same thing whichever broker is behind it, or the port is a
 * lie.
 */
export function eventBusContract(name: string, pods: () => Promise<Pods>, options: { timeoutMs?: number } = {}) {
  const timeout = options.timeoutMs ?? 15_000;

  describe(`event bus contract: ${name}`, () => {
    let open: Pods | null = null;

    afterEach(async () => {
      await open?.close();
      open = null;
    });

    async function start(subscribe: (pods: Pods) => void): Promise<Pods> {
      open = await pods();
      subscribe(open);
      await open.a.start();
      await open.b.start();
      return open;
    }

    test(
      'a group handles each event once across every pod running it',
      async () => {
        const group = unique('billing');
        const seen: string[] = [];
        const { a } = await start(({ a, b }) => {
          a.subscribe(sub(group, ['run.*'], 'group', (event) => void seen.push(event.id)));
          b.subscribe(sub(group, ['run.*'], 'group', (event) => void seen.push(event.id)));
        });
        const ids = Array.from({ length: 20 }, (_, i) => `evt_${group}_${i}`);
        await a.publish(ids.map((id) => ({ id, type: 'run.completed', tenantId: TENANT, key: 'run_1', payload: {} })));
        await eventually(() => expect(seen.length).toBe(20), timeout);
        await quiet();
        expect([...seen].sort()).toEqual([...ids].sort());
      },
      timeout + 5_000,
    );

    test(
      'two groups each get every event, and topics filter',
      async () => {
        const runs = unique('runs');
        const failures = unique('failures');
        const gotRuns: string[] = [];
        const gotFailures: string[] = [];
        const { a } = await start(({ a, b }) => {
          a.subscribe(sub(runs, ['run.*'], 'group', (event) => void gotRuns.push(event.type)));
          b.subscribe(sub(failures, ['#.failed'], 'group', (event) => void gotFailures.push(event.type)));
        });
        await a.publish([
          { type: 'run.completed', tenantId: TENANT, key: 'r', payload: {} },
          { type: 'run.failed', tenantId: TENANT, key: 'r', payload: {} },
          { type: 'interrupt.opened', tenantId: TENANT, key: 'r', payload: {} },
          { type: 'step.llm.failed', tenantId: TENANT, key: 'r', payload: {} },
        ]);
        await eventually(() => {
          expect([...gotRuns].sort()).toEqual(['run.completed', 'run.failed']);
          expect([...gotFailures].sort()).toEqual(['run.failed', 'step.llm.failed']);
        }, timeout);
      },
      timeout + 5_000,
    );

    test(
      'broadcast reaches every pod, and signals reach broadcast only',
      async () => {
        const group = unique('grp');
        const heardA: string[] = [];
        const heardB: string[] = [];
        const grouped: string[] = [];
        const { a } = await start(({ a, b }) => {
          a.subscribe(sub('sse-a', ['run.#', 'stream.#'], 'broadcast', (event) => void heardA.push(event.type)));
          b.subscribe(sub('sse-b', ['run.#', 'stream.#'], 'broadcast', (event) => void heardB.push(event.type)));
          a.subscribe(sub(group, ['#'], 'group', (event) => void grouped.push(event.type)));
        });
        await a.publish([{ type: 'run.waiting', tenantId: TENANT, key: 'r', payload: { n: 1 } }]);
        await a.signal([{ type: 'stream.appended', tenantId: TENANT, key: 'r', payload: { seq: 3 } }]);
        await eventually(() => {
          expect(heardA.sort()).toEqual(['run.waiting', 'stream.appended']);
          expect(heardB.sort()).toEqual(['run.waiting', 'stream.appended']);
          expect(grouped).toEqual(['run.waiting']);
        }, timeout);
        await quiet();
        expect(grouped).toEqual(['run.waiting']);
      },
      timeout + 5_000,
    );

    test(
      'an addressed signal reaches only the pod it names, however many there are',
      async () => {
        const heardA: unknown[] = [];
        const heardB: unknown[] = [];
        const { a, b } = await start(({ a, b }) => {
          a.subscribe(sub('sse-a', ['stream.#'], 'broadcast', (event) => void heardA.push(event.payload.seq)));
          b.subscribe(sub('sse-b', ['stream.#'], 'broadcast', (event) => void heardB.push(event.payload.seq)));
        });
        // Enough to need more than one NOTIFY on Postgres.
        const events = Array.from({ length: 150 }, (_, seq) => ({ type: 'stream.appended', tenantId: TENANT, key: 'r', payload: { attemptId: 's', seq, pad: 'x'.repeat(40) } }));
        await a.signalTo([
          { podId: b.podId, events },
          { podId: 'pod_nobody', events: [{ type: 'stream.appended', tenantId: TENANT, key: 'r', payload: { seq: -1 } }] },
        ]);
        await eventually(() => expect(heardB.length).toBe(150), timeout);
        await quiet();
        expect(heardB).toEqual(events.map((event) => event.payload.seq));
        // In memory both pods are one, so A is B.
        if (a !== b) expect(heardA).toEqual([]);
      },
      timeout + 5_000,
    );

    test(
      'a signals-only broadcast hears signals, addressed or not, and not durable publishes',
      async () => {
        const heard: string[] = [];
        const everything: string[] = [];
        const { a, b } = await start(({ b }) => {
          b.subscribe({ ...sub('watchers', ['run.*'], 'broadcast', (event) => void heard.push(event.type)), signalsOnly: true });
          // Alongside one that does hear publishes: they share a pod's queue on a broker.
          b.subscribe(sub('cancels', ['run.*'], 'broadcast', (event) => void everything.push(event.type)));
        });
        await a.publish([{ type: 'run.completed', tenantId: TENANT, key: 'run_1', payload: {} }]);
        await a.signal([{ type: 'run.waiting', tenantId: TENANT, key: 'run_1', payload: {} }]);
        await a.signalTo([{ podId: b.podId, events: [{ type: 'run.failed', tenantId: TENANT, key: 'run_1', payload: {} }] }]);
        await eventually(() => expect(everything).toHaveLength(3), timeout);
        await eventually(() => expect(heard).toHaveLength(2), timeout);
        await quiet();
        expect([...heard].sort()).toEqual(['run.failed', 'run.waiting']);
      },
      timeout + 5_000,
    );

    test(
      'a failed group handler is retried with its attempt number',
      async () => {
        const group = unique('flaky');
        const attempts: number[] = [];
        const { a } = await start(({ a }) => {
          a.subscribe(
            sub(group, ['run.*'], 'group', (_event, { attempt }) => {
              attempts.push(attempt);
              if (attempt < 2) throw new Error('not yet');
            }),
          );
        });
        await a.publish([{ type: 'run.completed', tenantId: TENANT, key: 'r', payload: {} }]);
        await eventually(() => expect(attempts).toEqual([1, 2]), timeout);
      },
      timeout + 5_000,
    );

    test(
      'a handler that keeps failing stops at maxAttempts',
      async () => {
        const group = unique('doomed');
        const attempts: number[] = [];
        const { a } = await start(({ a }) => {
          a.subscribe({
            ...sub(group, ['run.*'], 'group', (_event, { attempt }) => {
              attempts.push(attempt);
              throw new Error('never');
            }),
            maxAttempts: 2,
          });
        });
        await a.publish([{ type: 'run.failed', tenantId: TENANT, key: 'r', payload: {} }]);
        await eventually(() => expect(attempts).toEqual([1, 2]), timeout);
        // Past the first retry delay, nothing more arrives.
        await new Promise((resolve) => setTimeout(resolve, 2_500));
        expect(attempts).toEqual([1, 2]);
      },
      timeout + 10_000,
    );

    test(
      'an event round-trips intact',
      async () => {
        const group = unique('shape');
        let got: BusEvent | null = null;
        const { a } = await start(({ b }) => {
          b.subscribe(sub(group, ['interrupt.opened'], 'group', (event) => {
            got = event;
          }));
        });
        const occurredAt = new Date('2026-10-08T12:00:00.000Z');
        await a.publish([
          { id: `evt_${group}`, type: 'interrupt.opened', tenantId: TENANT, key: 'run_9', payload: { nested: { a: [1, 'two'] } }, occurredAt },
        ]);
        await eventually(() => expect(got).not.toBeNull(), timeout);
        expect(got as unknown as BusEvent).toEqual({
          id: `evt_${group}`,
          type: 'interrupt.opened',
          tenantId: TENANT,
          key: 'run_9',
          payload: { nested: { a: [1, 'two'] } },
          occurredAt,
        });
      },
      timeout + 5_000,
    );
  });
}

function sub(name: string, topics: string[], delivery: Subscription['delivery'], handle: Subscription['handle']): Subscription {
  return { name, topics, delivery, handle };
}

function unique(stem: string): string {
  return `${stem}_${crypto.randomUUID().slice(0, 8)}`;
}

/** Long enough for a duplicate delivery to show up if there was going to be one. */
function quiet(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 500));
}

export async function eventually(check: () => void | Promise<void>, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await check();
      return;
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
}

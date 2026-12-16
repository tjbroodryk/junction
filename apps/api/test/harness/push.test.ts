import { describe, expect, test } from 'bun:test';
import type { InvokeCommand } from '@aws-sdk/client-lambda';
import { type ScheduledWake, WakeDispatcher, type WakeSender } from '../../src/harness/application/wake-dispatcher.js';
import { parseWakeMessage } from '../../src/harness/domain/wake.js';
import { MemoryWakeStore } from '../../src/harness/infrastructure/memory/memory-wake-store.js';
import { CloudTasksWakeSender } from '../../src/harness/infrastructure/push/cloud-tasks-wake-sender.js';
import { HttpWakeSender } from '../../src/harness/infrastructure/push/http-wake-sender.js';
import { LambdaWakeSender, executionName } from '../../src/harness/infrastructure/push/lambda-wake-sender.js';
import { PushScheduler } from '../../src/harness/infrastructure/push/push-scheduler.js';

class RecordingSender implements WakeSender {
  readonly name = 'recording';
  readonly sent: ScheduledWake[] = [];
  failures = 0;
  constructor(
    readonly queues: boolean,
    readonly holdsDelays: boolean,
  ) {}
  async send(wake: ScheduledWake): Promise<void> {
    if (this.failures > 0) {
      this.failures -= 1;
      throw new Error('refused');
    }
    this.sent.push(wake);
  }
}

const until = async (check: () => boolean, ms = 2_000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

describe('the push scheduler', () => {
  test('a due wake to a sender that queues goes at once and leaves nothing behind', async () => {
    const store = new MemoryWakeStore();
    const sender = new RecordingSender(true, false);
    await new PushScheduler(store, sender).wake('run_1');
    expect(sender.sent.map((wake) => wake.target)).toEqual([{ kind: 'advance', runId: 'run_1' }]);
    expect(store.wakes.size).toBe(0);
  });

  test('a delayed wake waits in the outbox, once per dedupe key, unless the sender holds delays', async () => {
    const store = new MemoryWakeStore();
    const sender = new RecordingSender(true, false);
    const scheduler = new PushScheduler(store, sender);
    await scheduler.wake('run_1', { delayMs: 5_000, dedupeKey: 'run_1:retry:1' });
    await scheduler.wake('run_1', { delayMs: 5_000, dedupeKey: 'run_1:retry:1' });
    expect(sender.sent).toEqual([]);
    expect(store.wakes.size).toBe(1);

    const holding = new RecordingSender(true, true);
    const held = new MemoryWakeStore();
    await new PushScheduler(held, holding).drain('k', { delayMs: 5_000 });
    expect(holding.sent.map((wake) => wake.target)).toEqual([{ kind: 'drain', resourceKey: 'k' }]);
    expect(held.wakes.size).toBe(0);
  });

  test('a sender that does the work is never called from the scheduling request', async () => {
    const store = new MemoryWakeStore();
    const sender = new RecordingSender(false, false);
    await new PushScheduler(store, sender).wake('run_1');
    expect(sender.sent).toEqual([]);
    expect(store.wakes.size).toBe(1);
  });

  test('a send that fails leaves the wake for a dispatcher, due as it was', async () => {
    const store = new MemoryWakeStore();
    const sender = new RecordingSender(true, false);
    sender.failures = 1;
    await new PushScheduler(store, sender).wake('run_1');
    expect(sender.sent).toEqual([]);
    expect(await store.takeDue(new Date(), 10, 1_000)).toHaveLength(1);
  });
});

describe('the wake dispatcher', () => {
  test('sends what is due and leaves what is not', async () => {
    const store = new MemoryWakeStore();
    const sender = new RecordingSender(true, false);
    await store.add({ target: { kind: 'advance', runId: 'due' }, dueAt: new Date(Date.now() - 1), dedupeKey: null });
    await store.add({ target: { kind: 'advance', runId: 'later' }, dueAt: new Date(Date.now() + 60_000), dedupeKey: null });
    expect(await new WakeDispatcher(store, sender, { concurrency: 4 }).dispatchDue()).toBe(1);
    expect(sender.sent.map((wake) => wake.target)).toEqual([{ kind: 'advance', runId: 'due' }]);
    expect(store.wakes.size).toBe(1);
  });

  test('a failed send comes back later, and is given up on after ten attempts', async () => {
    const store = new MemoryWakeStore();
    const sender = new RecordingSender(true, false);
    sender.failures = Number.POSITIVE_INFINITY;
    const wake = (await store.add({ target: { kind: 'advance', runId: 'run_1' }, dueAt: new Date(), dedupeKey: null }))!;
    const dispatcher = new WakeDispatcher(store, sender, { concurrency: 4 });

    await dispatcher.dispatchDue();
    const backedOff = store.wakes.get(wake.id)!;
    expect(backedOff.attempts).toBe(1);
    expect(backedOff.dueAt.getTime()).toBeGreaterThan(Date.now());

    backedOff.attempts = 9;
    backedOff.dueAt = new Date();
    await dispatcher.dispatchDue();
    expect(store.wakes.size).toBe(0);
  });

  test('always on, a wake added later is sent when it comes due, not at the next idle look', async () => {
    const store = new MemoryWakeStore();
    const sender = new RecordingSender(true, false);
    const dispatcher = new WakeDispatcher(store, sender, { concurrency: 4 });
    dispatcher.start();
    try {
      await new Promise((resolve) => setTimeout(resolve, 20));
      const started = Date.now();
      await store.add({ target: { kind: 'advance', runId: 'run_1' }, dueAt: new Date(started + 150), dedupeKey: null });
      await until(() => sender.sent.length === 1);
      expect(Date.now() - started).toBeGreaterThanOrEqual(140);
      expect(Date.now() - started).toBeLessThan(1_000);
    } finally {
      await dispatcher.stop();
    }
  });

  test('on the way out of a request: only with a sender that queues, and at most once a second', async () => {
    const store = new MemoryWakeStore();
    const direct = new RecordingSender(false, false);
    await store.add({ target: { kind: 'advance', runId: 'run_1' }, dueAt: new Date(), dedupeKey: null });
    await new WakeDispatcher(store, direct, { concurrency: 4 }).dispatchDueIfAny();
    expect(direct.sent).toEqual([]);

    const queued = new RecordingSender(true, false);
    const dispatcher = new WakeDispatcher(store, queued, { concurrency: 4 });
    await dispatcher.dispatchDueIfAny();
    expect(queued.sent).toHaveLength(1);
    await store.add({ target: { kind: 'advance', runId: 'run_2' }, dueAt: new Date(), dedupeKey: null });
    await dispatcher.dispatchDueIfAny();
    expect(queued.sent).toHaveLength(1);
  });

  test('without a sender it does nothing', async () => {
    const store = new MemoryWakeStore();
    await store.add({ target: { kind: 'advance', runId: 'run_1' }, dueAt: new Date(), dedupeKey: null });
    expect(await new WakeDispatcher(store, null, { concurrency: 4 }).dispatchDue()).toBe(0);
    expect(store.wakes.size).toBe(1);
  });
});

const WAKE: ScheduledWake = { id: '7', target: { kind: 'advance', runId: 'run_1' }, dueAt: new Date(), dedupeKey: null, attempts: 1 };

describe('the senders', () => {
  test('http: a binary CloudEvent whose body is the wake, token and all', async () => {
    const requests: { url: string; init: RequestInit }[] = [];
    const sender = new HttpWakeSender({
      url: 'http://broker/default',
      delivery: 'queue',
      token: 'secret',
      fetch: (async (url: string, init: RequestInit) => {
        requests.push({ url, init });
        return new Response(null, { status: 202 });
      }) as typeof fetch,
    });
    await sender.send(WAKE);
    const headers = requests[0]!.init.headers as Record<string, string>;
    expect(headers['ce-type']).toBe('dev.junction.advance');
    expect(headers['x-junction-token']).toBe('secret');
    expect(parseWakeMessage(JSON.parse(requests[0]!.init.body as string))).toEqual({ kind: 'advance', runId: 'run_1', wakeId: '7', token: 'secret' });
  });

  test('http: anything but a 2xx is a failed send', async () => {
    const sender = new HttpWakeSender({ url: 'http://x', delivery: 'direct', token: null, fetch: (async () => new Response(null, { status: 503 })) as unknown as typeof fetch });
    expect(sender.send(WAKE)).rejects.toThrow('503');
  });

  test('lambda: due wakes invoke the advance function; delayed ones start one named timer', async () => {
    const commands: InvokeCommand[] = [];
    const lambda = {
      send: async (command: InvokeCommand) => {
        commands.push(command);
        if (commands.length === 3) throw Object.assign(new Error('started'), { name: 'DurableExecutionAlreadyStartedException' });
        return {};
      },
    };
    const sender = new LambdaWakeSender(lambda as never, { advanceFunction: 'advance:live', timerFunction: 'timer:live', token: 'secret' });
    await sender.send(WAKE);
    const delayed = { ...WAKE, dueAt: new Date(Date.now() + 90_500), dedupeKey: 'run_1:retry:2' };
    await sender.send(delayed);
    await sender.send(delayed);

    expect(commands[0]!.input).toMatchObject({ FunctionName: 'advance:live', InvocationType: 'Event' });
    expect(JSON.parse(Buffer.from(commands[0]!.input.Payload as Uint8Array).toString())).toEqual({ kind: 'advance', runId: 'run_1', wakeId: '7', token: 'secret' });
    expect(commands[1]!.input).toMatchObject({ FunctionName: 'timer:live', DurableExecutionName: executionName(delayed) });
    expect(JSON.parse(Buffer.from(commands[1]!.input.Payload as Uint8Array).toString()).delaySeconds).toBe(91);
    expect(executionName(delayed)).toMatch(/^[0-9a-f]{64}$/);
  });

  test('lambda: without a timer function it does not hold delays', () => {
    expect(new LambdaWakeSender({ send: async () => ({}) } as never, { advanceFunction: 'a', timerFunction: null, token: null }).holdsDelays).toBe(false);
  });

  test('cloud tasks: a scheduled task named after its dedupe key, an existing one is success', async () => {
    const bodies: { task: Record<string, unknown> }[] = [];
    const sender = new CloudTasksWakeSender({
      queue: 'projects/p/locations/l/queues/q',
      targetUrl: 'https://junction/v1/internal/wake',
      serviceAccount: 'wakes@p.iam.gserviceaccount.com',
      token: 'secret',
      accessToken: async () => 'gcp',
      fetch: (async (_url: string, init: RequestInit) => {
        bodies.push(JSON.parse(init.body as string));
        return new Response(null, { status: bodies.length === 2 ? 409 : 200 });
      }) as typeof fetch,
    });
    const delayed = { ...WAKE, dueAt: new Date('2030-01-01T00:00:00Z'), dedupeKey: 'run_1:timer' };
    await sender.send(delayed);
    await sender.send(delayed);
    const task = bodies[0]!.task as { name: string; scheduleTime: string; httpRequest: { body: string; oidcToken: unknown } };
    expect(task.name).toStartWith('projects/p/locations/l/queues/q/tasks/');
    expect(task.scheduleTime).toBe('2030-01-01T00:00:00.000Z');
    expect(task.httpRequest.oidcToken).toEqual({ serviceAccountEmail: 'wakes@p.iam.gserviceaccount.com' });
    expect(JSON.parse(Buffer.from(task.httpRequest.body, 'base64').toString())).toEqual({ kind: 'advance', runId: 'run_1', wakeId: '7', token: 'secret' });
  });

  test('a structured CloudEvent carries the wake as its data', () => {
    expect(parseWakeMessage({ specversion: '1.0', type: 'dev.junction.drain', data: { kind: 'drain', resourceKey: 'k' } })).toEqual({ kind: 'drain', resourceKey: 'k', wakeId: undefined, token: undefined });
    expect(parseWakeMessage({ kind: 'advance' })).toBeNull();
  });
});

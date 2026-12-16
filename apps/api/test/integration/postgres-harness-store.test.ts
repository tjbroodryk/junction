import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import type { RunApprovals } from '@junction/shared/v1';
import { sql } from 'drizzle-orm';
import { overridesSay } from '../../src/harness/domain/approval.js';
import { PgUnitOfWork } from '../../src/database/unit-of-work.js';
import { Together } from '../../src/harness/application/together.js';
import { fenceOf } from '../../src/harness/domain/frame.js';
import type { PostgresHarnessStore } from '../../src/harness/infrastructure/postgres/postgres-harness-store.js';
import { harnessStore } from '../support/stores.js';
import { PostgresRunPauseStore } from '../../src/harness/infrastructure/postgres/postgres-run-pause-store.js';
import { PostgresToolHandOutStore } from '../../src/harness/infrastructure/postgres/postgres-tool-hand-out-store.js';
import { InterruptId, RunId, SystemClock } from '../../src/kernel/index.js';
import { closeTestPool, seedTenant, testDb, truncateAll } from '../support/database.js';
import { must } from '../harness/support.js';

describe('postgres harness store', () => {
  const store = () => harnessStore(new PgUnitOfWork(testDb() as never));
  let tenantId: string;

  beforeEach(async () => {
    await truncateAll();
    tenantId = await seedTenant();
  });
  afterAll(closeTestPool);

  const newRun = async (extra: { groupKey?: string; parentRunId?: string } = {}) => {
    const { run } = await store().createRun({
      id: RunId.create().value,
      tenantId,
      processKind: 'workflow',
      processName: 'flow',
      definition: { kind: 'workflow' } as never,
      input: null,
      ...extra,
    });
    return run;
  };

  test('sibling steps opening frames at once each get their own seq', async () => {
    const run = await newRun();
    const opened = await Promise.all(
      Array.from({ length: 24 }, (_, i) =>
        store().openFrame({ runId: run.id, tenantId, key: `item:${i}`, kind: 'tool', input: null, leaseMs: 60_000 }),
      ),
    );
    const seqs = opened.map(({ frame }) => frame.seq).sort((a, b) => a - b);
    expect(seqs).toEqual(Array.from({ length: 24 }, (_, i) => i + 1));
    expect(opened.every(({ reused }) => !reused)).toBe(true);
  });

  test("side-by-side steps' writes go one statement per kind, and each step gets back its own answer", async () => {
    let statements = 0;
    const db = testDb();
    const counting = new Proxy(db, {
      get: (target, prop) =>
        prop === 'execute'
          ? (...args: unknown[]) => {
              statements += 1;
              return (target.execute as (...a: unknown[]) => unknown).apply(target, args);
            }
          : Reflect.get(target, prop),
    });
    const batched = harnessStore(new PgUnitOfWork(counting as never));
    const run = await newRun();
    const open = (key: string) => ({ runId: run.id, tenantId, key, kind: 'tool', input: { key }, leaseMs: 60_000, leasedBy: 'pod_1' });
    const { frame: retried } = await store().openFrame(open('retried'));
    await store().finishFrame(retried.id, { status: 'retry_wait', nextAttemptAt: new Date() });
    const { frame: live } = await store().openFrame(open('live'));

    statements = 0;
    const opened = await Together.run(run.id, () => Promise.all(['a', 'retried', 'live', 'b'].map((key) => batched.openFrame(open(key)))));
    expect(statements).toBe(1);
    expect(opened.map(({ frame, reused }) => [frame.key, frame.attempt, reused])).toEqual([
      ['a', 1, false],
      ['retried', 2, false],
      ['live', 1, true],
      ['b', 1, false],
    ]);
    const [a, , , b] = opened.map(({ frame }) => frame);
    expect([a!.seq, b!.seq]).toEqual([live.seq + 1, live.seq + 2]);

    statements = 0;
    const finished = await Together.run(run.id, () =>
      Promise.all([
        batched.finishFrame(a!.id, { status: 'completed', output: { n: 1 } }, fenceOf(a!)),
        // A fence from an attempt that has moved on lands nothing.
        batched.finishFrame(b!.id, { status: 'completed', output: { n: 2 } }, { attempt: 7, leasedBy: 'pod_1' }),
        batched.finishFrame(live.id, { status: 'failed', error: { kind: 'x', message: 'no', terminal: true } }),
      ]),
    );
    expect(statements).toBe(1);
    expect(finished.map((frame) => frame && [frame.status, frame.output, frame.error?.message ?? null])).toEqual([
      ['completed', { n: 1 }, null],
      null,
      ['failed', null, 'no'],
    ]);
    expect(must(await store().getFrame(b!.id)).status).toBe('running');

    statements = 0;
    const call = (frameId: string, key: string) => ({
      id: '',
      runId: run.id,
      rootRunId: run.id,
      tenantId,
      frameId,
      kind: 'tool_call' as const,
      key,
      payload: { toolCallId: key, toolName: 'echo', queue: 'default' },
    });
    const offered = await Together.run(run.id, () =>
      Promise.all([batched.openInterruptsOffering([call(a!.id, 'tool_call:a')]), batched.openInterruptsOffering([call(b!.id, 'tool_call:b')])]),
    );
    expect(statements).toBe(1);
    expect(offered.map(({ interrupts, offered: ids }) => [interrupts.map((i) => i.key), ids.length])).toEqual([
      [['tool_call:a'], 1],
      [['tool_call:b'], 1],
    ]);
    expect(offered[0]!.offered).toEqual([{ id: offered[0]!.interrupts[0]!.id, leaseUntil: null }]);
  });

  test('side-by-side opens of one key still make one frame, opened by one of them', async () => {
    const run = await newRun();
    // One store, so the three land in one batch: separate stores race as separate statements.
    const one = store();
    const opened = await Together.run(run.id, () =>
      Promise.all(Array.from({ length: 3 }, () => one.openFrame({ runId: run.id, tenantId, key: 'same', kind: 'tool', input: null, leaseMs: 60_000, leasedBy: 'pod_1' }))),
    );
    expect(new Set(opened.map(({ frame }) => frame.id)).size).toBe(1);
    expect(opened.map(({ reused }) => reused)).toEqual([false, true, true]);
  });

  test('racing opens of one key make one frame, and later frames still sort after it', async () => {
    const run = await newRun();
    const opened = await Promise.all(
      Array.from({ length: 8 }, () =>
        store().openFrame({ runId: run.id, tenantId, key: 'same', kind: 'tool', input: null, leaseMs: 60_000 }),
      ),
    );
    expect(new Set(opened.map(({ frame }) => frame.id)).size).toBe(1);
    const { frame: next } = await store().openFrame({ runId: run.id, tenantId, key: 'next', kind: 'tool', input: null, leaseMs: 60_000 });
    expect(next.seq).toBeGreaterThan(opened[0]?.frame.seq ?? Number.POSITIVE_INFINITY);
  });

  test('opening a frame again takes up a retry or a lapsed lease as the next attempt, resumes one waiting on capacity, and leaves a live one be', async () => {
    const run = await newRun();
    const open = (key: string, leaseMs = 60_000) => store().openFrame({ runId: run.id, tenantId, key, kind: 'tool', input: { k: key }, leaseMs, leasedBy: 'pod_1' });
    const events = async (frameId: string) =>
      (await testDb().execute<{ seq: number; type: string; payload: unknown }>(sql`SELECT seq, type, payload FROM frame_event WHERE frame_id = ${frameId} ORDER BY seq`)).rows;

    const { frame: first } = await open('a');
    expect(first).toMatchObject({ status: 'running', attempt: 1, input: { k: 'a' }, leasedBy: 'pod_1' });
    expect((await open('a')).reused).toBe(true);

    const fence = { attempt: 1, leasedBy: 'pod_1' };
    expect(await store().finishFrame(first.id, { status: 'retry_wait', error: { kind: 'x', message: 'boom', terminal: false }, nextAttemptAt: new Date(Date.now() + 1_000) }, { attempt: 2, leasedBy: 'pod_1' })).toBeNull();
    const waiting = await store().finishFrame(first.id, { status: 'retry_wait', error: { kind: 'x', message: 'boom', terminal: false }, nextAttemptAt: new Date(Date.now() + 1_000) }, fence);
    expect(waiting).toMatchObject({ status: 'retry_wait', leaseUntil: null, leasedBy: null });
    expect(waiting?.nextAttemptAt).toBeInstanceOf(Date);
    const retried = await open('a');
    expect(retried).toMatchObject({ reused: false, frame: { status: 'running', attempt: 2, nextAttemptAt: null } });

    await store().finishFrame(first.id, { status: 'resource_wait' }, { attempt: 2, leasedBy: 'pod_1' });
    expect((await open('a')).frame).toMatchObject({ status: 'running', attempt: 2 });

    const { frame: lapsed } = await open('b', -1_000);
    expect((await open('b')).frame).toMatchObject({ id: lapsed.id, attempt: 2 });

    const done = await store().finishFrame(first.id, { status: 'completed', output: { ok: true } }, { attempt: 2, leasedBy: 'pod_1' });
    expect(done).toMatchObject({ status: 'completed', output: { ok: true } });
    expect(done?.endedAt).toBeInstanceOf(Date);
    expect((await events(first.id)).map(({ seq, type }) => [seq, type])).toEqual([
      [1, 'start'],
      [2, 'retry_wait'],
      [3, 'start'],
      [4, 'resource_wait'],
      [5, 'resume'],
      [6, 'completed'],
    ]);
    expect((await events(first.id))[1]?.payload).toEqual({ kind: 'x', message: 'boom', terminal: false });
  });

  test('frame events written at once on one frame each get their own seq', async () => {
    const run = await newRun();
    const { frame } = await store().openFrame({ runId: run.id, tenantId, key: 'k', kind: 'tool', input: null, leaseMs: 60_000 });
    await Promise.all(Array.from({ length: 16 }, (_, i) => store().recordFrameEvent(frame.id, 'note', { i })));
    const rows = await testDb().execute<{ seq: number }>(
      sql`SELECT seq FROM frame_event WHERE frame_id = ${frame.id} ORDER BY seq`,
    );
    // The open's own `start` is 1.
    expect(rows.rows.map((row) => row.seq)).toEqual(Array.from({ length: 17 }, (_, i) => i + 1));
  });

  test('runs of one definition share its row, and a pod that never wrote it reads it back', async () => {
    const definition = { kind: 'workflow', nodes: { a: { type: 'tool' } } } as never;
    const reordered = { nodes: { a: { type: 'tool' } }, kind: 'workflow' } as never;
    const writer = store();
    const first = await writer.createRun({ id: RunId.create().value, tenantId, processKind: 'workflow', processName: 'flow', definition, input: null });
    await store().createRun({ id: RunId.create().value, tenantId, processKind: 'workflow', processName: 'flow', definition: reordered, input: null });
    const rows = await testDb().execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM run_definition`);
    expect(rows.rows[0]!.n).toBe(1);
    expect((await store().getRun(first.run.id))!.definition).toEqual(definition);
    expect((await store().loadRunForPlanning(first.run.id))!.run.definition).toEqual(definition);
  });

  test('a repeated idempotency key finds the run the first made', async () => {
    const start = () =>
      store().createRun({ id: RunId.create().value, tenantId, processKind: 'workflow', processName: 'flow', definition: { kind: 'workflow' } as never, input: null, idempotencyKey: 'once' });
    const first = await start();
    const again = await start();
    expect([first.created, again.created]).toEqual([true, false]);
    expect(again.run.id).toBe(first.run.id);
  });

  test('racing starts on one key, and one key twice in a batch, make one run that every caller gets back', async () => {
    const input = (key: string) => ({ id: RunId.create().value, tenantId, processKind: 'workflow' as const, processName: 'flow', definition: { kind: 'workflow' } as never, input: null, idempotencyKey: key });
    const raced = await Promise.all(Array.from({ length: 8 }, () => store().createRun(input('raced'))));
    expect(raced.filter((result) => result.created)).toHaveLength(1);
    expect(new Set(raced.map((result) => result.run.id)).size).toBe(1);

    const batch = await store().createRuns([input('twice'), input('twice'), input('other')]);
    expect(batch.map((result) => result.created)).toEqual([true, false, true]);
    expect(batch[1]!.run.id).toBe(batch[0]!.run.id);
    expect((await testDb().execute<{ count: number }>(sql`SELECT count(*)::int AS count FROM run`)).rows[0]?.count).toBe(3);
  });

  test("a key is held by `run_idempotency`, so it finds its run even once the run's row has gone", async () => {
    const first = await store().createRun({ id: RunId.create().value, tenantId, processKind: 'workflow', processName: 'flow', definition: { kind: 'workflow' } as never, input: null, idempotencyKey: 'kept' });
    await testDb().execute(sql`DELETE FROM run WHERE id = ${first.run.id}`);
    const again = store().createRun({ id: RunId.create().value, tenantId, processKind: 'workflow', processName: 'flow', definition: { kind: 'workflow' } as never, input: null, idempotencyKey: 'kept' });
    // The run is gone and nothing else can have the key: that's an error, never a second run.
    await expect(again).rejects.toThrow('cannot be found');
    expect((await testDb().execute<{ count: number }>(sql`SELECT count(*)::int AS count FROM run`)).rows[0]?.count).toBe(0);
  });

  test('an interrupt id names its run', () => {
    const runId = RunId.create().value;
    expect(InterruptId.runOf(InterruptId.forRun(runId).value)).toBe(runId);
    expect(InterruptId.runOf('int_madeup')).toBeNull();
  });

  test('a group is stale once nothing has touched it or started a run under it', async () => {
    await newRun({ groupKey: 'busy' });
    await store().touchGroup(tenantId, 'idle');
    // Both rows look an hour old; only `busy` has had a run since.
    await testDb().execute(sql`UPDATE run_group SET touched_at = now() - interval '2 hours'`);
    const stale = await store().staleOpenGroups(new Date(Date.now() - 60 * 60_000), 10);
    expect(stale.map((group) => group.groupKey)).toEqual(['idle']);
  });

  test('a group is counted by status over its root runs only', async () => {
    const a = await newRun({ groupKey: 'batch' });
    await newRun({ groupKey: 'batch' });
    await newRun({ groupKey: 'batch', parentRunId: a.id });
    await newRun({ groupKey: 'other' });
    await store().updateRun(a.id, { status: 'completed' });

    expect(await store().countGroupRuns(tenantId, 'batch')).toEqual({ completed: 1, queued: 1 });
    expect(await store().countGroupRuns(tenantId, 'none')).toEqual({});
  });

  test('a group has active roots until its last root ends, whatever its children are doing', async () => {
    const a = await newRun({ groupKey: 'batch' });
    const b = await newRun({ groupKey: 'batch' });
    await newRun({ groupKey: 'batch', parentRunId: a.id });
    expect(await store().groupHasActiveRoots(tenantId, 'batch')).toBe(true);
    await store().updateRun(a.id, { status: 'completed' });
    await store().updateRun(b.id, { status: 'failed' });
    expect(await store().groupHasActiveRoots(tenantId, 'batch')).toBe(false);
    expect(await store().groupHasActiveRoots(tenantId, 'none')).toBe(false);
  });

  test("workers' tool results arriving together are written in fewer statements, each caller given back only its own", async () => {
    let statements = 0;
    const db = testDb();
    const counting = new Proxy(db, {
      get: (target, prop) =>
        prop === 'execute'
          ? (...args: unknown[]) => {
              statements += 1;
              return (target.execute as (...a: unknown[]) => unknown).apply(target, args);
            }
          : Reflect.get(target, prop),
    });
    const batched = harnessStore(new PgUnitOfWork(counting as never));
    const runs = [await newRun(), await newRun()];
    // Idle and not due, as runs waiting on their calls are: an answer is what wakes them.
    for (const run of runs) await store().updateRun(run.id, { nextWakeAt: null });
    const calls = await store().openInterrupts(
      Array.from({ length: 12 }, (_, n) => ({
        id: InterruptId.forRun(runs[n % 2]!.id).value,
        runId: runs[n % 2]!.id,
        rootRunId: runs[n % 2]!.id,
        tenantId,
        frameId: null,
        kind: 'tool_call' as const,
        key: `tool_call:c${n}`,
        payload: { toolName: 'echo', conversationId: null },
      })),
    );
    const answer = (id: string, n: number, tenant = tenantId) =>
      batched.resolveInterrupts({ resolutions: [{ id, resolution: { outcome: 'success', output: n }, handout: n + 1 }], resolvedBy: `w${n}`, plainToolCallOf: tenant });

    statements = 0;
    const results = await Promise.all([
      ...calls.map((call, n) => answer(call.id, n)),
      // The first call answered twice, and one answered as another tenant's: neither applies.
      answer(calls[0]!.id, 99),
      answer(calls[1]!.id, 98, 'ten_other000000000000000'),
    ]);
    expect(statements).toBeLessThan(14);
    expect(results.slice(0, 12).map((result) => result.interrupts.map((i) => [i.id, i.resolvedBy, i.resolvedHandout]))).toEqual(
      calls.map((call, n) => [[call.id, `w${n}`, n + 1]]),
    );
    expect(results.slice(12).map((result) => result.interrupts)).toEqual([[], []]);
    // Each run woken, and once within a statement. Two statements out at once
    // can each find a run idle and both wake it, as two answers always could.
    expect([...new Set(results.flatMap((result) => result.wake))].sort()).toEqual(runs.map((run) => run.id).sort());
  });

  test('resolutions of every kind go in one batch, each row with its own status and checks, an interrupt named twice the first one’s', async () => {
    // One statement out at a time, so everything after the first goes together in the second.
    const batched = harnessStore(new PgUnitOfWork(testDb() as never), { batches: { concurrency: 1, maxBatch: 100, maxWaitMs: 0, waitFrom: 1 } });
    const run = await newRun();
    const open = (key: string, kind: 'tool_call' | 'event', payload: Record<string, unknown>) => ({ id: InterruptId.forRun(run.id).value, runId: run.id, rootRunId: run.id, tenantId, frameId: null, kind, key, payload });
    const [first, plain, chatty, event, twice] = await store().openInterrupts([
      open('first', 'event', {}),
      open('plain', 'tool_call', { conversationId: null }),
      open('chatty', 'tool_call', { conversationId: 'conv_1' }),
      open('event', 'event', {}),
      open('twice', 'event', {}),
    ]);

    const results = await Promise.all([
      batched.resolveInterrupts({ resolutions: [{ id: first!.id, resolution: {} }], resolvedBy: null }),
      batched.resolveInterrupts({ resolutions: [{ id: plain!.id, resolution: { outcome: 'success' } }], resolvedBy: 'w', plainToolCallOf: tenantId }),
      // Checked as a plain tool result, so not resolved; the rows around it are not checked so.
      batched.resolveInterrupts({ resolutions: [{ id: chatty!.id, resolution: { outcome: 'success' } }], resolvedBy: 'w', plainToolCallOf: tenantId }),
      batched.resolveInterrupts({ resolutions: [{ id: event!.id, resolution: { event: 'go' } }], resolvedBy: null, status: 'expired' }),
      batched.resolveInterrupts({ resolutions: [{ id: twice!.id, resolution: { reason: 'cancelled' } }], resolvedBy: null, status: 'cancelled' }),
      batched.resolveInterrupts({ resolutions: [{ id: twice!.id, resolution: { answered: true } }], resolvedBy: 'late' }),
    ]);

    expect(results.map((result) => result.interrupts.map((i) => [i.id, i.status]))).toEqual([
      [[first!.id, 'resolved']],
      [[plain!.id, 'resolved']],
      [],
      [[event!.id, 'expired']],
      [[twice!.id, 'cancelled']],
      [],
    ]);
    expect(await store().getInterrupt(twice!.id)).toMatchObject({ status: 'cancelled', resolution: { reason: 'cancelled' }, resolvedBy: null });
    expect((await store().getInterrupt(chatty!.id))?.status).toBe('open');
  });

  test('finds the interrupts holding a reservation, now or on an earlier attempt, and no others', async () => {
    const run = await newRun();
    const other = await newRun();
    const open = (runId: string, key: string, reservationId: string) => ({
      id: InterruptId.forRun(runId).value,
      runId,
      rootRunId: runId,
      tenantId,
      frameId: null,
      kind: 'tool_call' as const,
      key,
      payload: {},
      hold: { reservationId, heldClaims: [] },
    });
    const [holding, retried] = await store().openInterrupts([
      open(run.id, 'a', 'res_1'),
      open(run.id, 'b', 'res_1'),
      open(run.id, 'c', 'res_2'),
      open(other.id, 'd', 'res_1'),
    ]);
    // `b` was retried: its first attempt's hold settled, the next not yet booked.
    await store().patchInterruptPayload(String(retried?.id), { awaitingRetry: true }, { reservationId: null, settledHolds: [{ reservationId: 'res_1', heldClaims: [], usage: null }] });

    const found = await store().interruptsHolding(run.id, 'res_1');
    expect(found.map((interrupt) => interrupt.id).sort()).toEqual([String(holding?.id), String(retried?.id)].sort());
  });

  describe('runs owed a wake', () => {
    const later = () => new Date(Date.now() + 60_000);
    // A second ahead: an answer stamps the database's now(), which can run a few ms ahead of this clock.
    const due = async () => (await store().runsNeedingWake(new Date(Date.now() + 1_000), 100)).map((owed) => owed.id);
    const openOne = async (runId: string) => {
      const [opened] = await store().openInterrupts([
        { id: InterruptId.forRun(runId).value, runId, rootRunId: runId, tenantId, frameId: null, kind: 'tool_call', key: `k_${runId}`, payload: {} },
      ]);
      return opened?.id ?? '';
    };

    test('a new run is due until an advance takes it up, and one waiting on the caller is not', async () => {
      const queued = await newRun();
      expect(await due()).toContain(queued.id);

      await store().acquireRunLease(queued.id, 'w1', later());
      const id = await openOne(queued.id);
      await store().releaseRunLease(queued.id, 'w1', { status: 'waiting', nextWakeAt: null });
      expect(await due()).not.toContain(queued.id);

      // Answered, and the wake that should follow is lost: the answer itself marked the run due.
      await store().resolveInterrupt(id, { outcome: 'success' }, 'test');
      expect(await due()).toContain(queued.id);
    });

    test('a resolution landing during an advance is kept when the advance lets go', async () => {
      const running = await newRun();
      await store().acquireRunLease(running.id, 'w1', later());
      const id = await openOne(running.id);
      await store().resolveInterrupt(id, { outcome: 'success' }, 'test');
      // The advance parks thinking it waits on the caller (its state predates the answer).
      await store().releaseRunLease(running.id, 'w1', { status: 'waiting', nextWakeAt: null });
      expect(await due()).toContain(running.id);
    });

    /** Runs `answer` in a transaction held open until the returned release is called. */
    const uncommitted = async (answer: (inTx: PostgresHarnessStore) => Promise<unknown>) => {
      const uow = new PgUnitOfWork(testDb() as never);
      const inTx = harnessStore(uow);
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      let answered!: () => void;
      const done = new Promise<void>((resolve) => (answered = resolve));
      const committed = uow.run(async () => {
        await answer(inTx);
        answered();
        await held;
      });
      await done;
      return { release, committed };
    };
    const settledWithin = (work: Promise<unknown>, ms: number) =>
      Promise.race([work.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms))]);

    test('sibling resolutions on a run already due do not wait on each other', async () => {
      const due = await newRun();
      const first = await openOne(due.id);
      const [second] = await store().openInterrupts([
        { id: InterruptId.forRun(due.id).value, runId: due.id, rootRunId: due.id, tenantId, frameId: null, kind: 'tool_call', key: 'k_second', payload: {} },
      ]);
      const { release, committed } = await uncommitted((inTx) => inTx.resolveInterrupt(first, { outcome: 'success' }, 'a'));
      try {
        expect(await settledWithin(store().resolveInterrupt(second!.id, { outcome: 'success' }, 'b'), 1_000)).toBe(true);
      } finally {
        release();
        await committed;
      }
    });

    test('a run lease waits for a resolution still committing, so the advance reads it', async () => {
      const due = await newRun();
      const id = await openOne(due.id);
      const { release, committed } = await uncommitted((inTx) => inTx.resolveInterrupt(id, { outcome: 'success' }, 'a'));
      const claimed = store().acquireRunLease(due.id, 'w1', later());
      try {
        expect(await settledWithin(claimed, 300)).toBe(false);
      } finally {
        release();
        await committed;
      }
      expect((await claimed)?.leasedBy).toBe('w1');
      expect((await store().getInterrupt(id))?.status).toBe('resolved');
    });

    test('a resolution wakes only a run it made due from idle; a held one is woken by its release', async () => {
      const run = await newRun();
      await store().acquireRunLease(run.id, 'w1', later());
      const [a, b, c] = await store().openInterrupts(
        ['a', 'b', 'c'].map((key) => ({ id: InterruptId.forRun(run.id).value, runId: run.id, rootRunId: run.id, tenantId, frameId: null, kind: 'tool_call' as const, key, payload: {} })),
      );
      await store().releaseRunLease(run.id, 'w1', { status: 'waiting', nextWakeAt: null });

      // Idle: this answer made it due, so wakes it.
      expect((await store().resolveInterrupts({ resolutions: [{ id: a!.id, resolution: {} }], resolvedBy: null })).wake).toEqual([run.id]);
      // Already due, nobody on it: a wake is coming, and its advance sees this one too.
      expect((await store().resolveInterrupts({ resolutions: [{ id: b!.id, resolution: {} }], resolvedBy: null })).wake).toEqual([]);

      // Held by an advance: stamped, not woken; letting go of it due says so.
      await store().acquireRunLease(run.id, 'w2', later());
      expect((await store().resolveInterrupts({ resolutions: [{ id: c!.id, resolution: {} }], resolvedBy: null })).wake).toEqual([]);
      expect(await store().releaseRunLease(run.id, 'w2', { status: 'waiting', nextWakeAt: null })).toEqual({ due: true });
    });

    test('a wake asked for while a run is held is kept by its release; one asked for after finds nobody to read it', async () => {
      const run = await newRun();
      await store().acquireRunLease(run.id, 'w1', later());
      expect(await store().requestWake(run.id)).toEqual({ held: true });
      expect(await store().releaseRunLease(run.id, 'w1', { status: 'waiting', nextWakeAt: null })).toEqual({ due: true });

      // A note landing while the release is still committing waits for it,
      // then finds the run let go: its asker wakes it, so it is never stranded.
      await store().acquireRunLease(run.id, 'w2', later());
      const { release, committed } = await uncommitted((inTx) => inTx.releaseRunLease(run.id, 'w2', { status: 'waiting', nextWakeAt: null }));
      const asked = store().requestWake(run.id);
      expect(await settledWithin(asked, 300)).toBe(false);
      release();
      await committed;
      expect(await asked).toEqual({ held: false });
    });

    test('releases going together are each worked out as alone: a wake asked for, a stamp kept against the parked time, a lease lost', async () => {
      // One statement out at a time, so the three after the first go together.
      const batched = harnessStore(new PgUnitOfWork(testDb() as never), { batches: { concurrency: 1, maxBatch: 100, maxWaitMs: 0, waitFrom: 1 } });
      const [first, asked, stamped, lost] = [await newRun(), await newRun(), await newRun(), await newRun()];
      for (const run of [first, asked, stamped]) await store().acquireRunLease(run.id, 'w1', later());
      await store().acquireRunLease(lost.id, 'w2', later());
      await store().requestWake(asked.id);
      const soon = new Date(Date.now() - 1_000);
      await store().updateRun(stamped.id, { nextWakeAt: soon });

      const parked = later();
      const results = await Promise.all([
        batched.releaseRunLease(first.id, 'w1', { status: 'waiting', nextWakeAt: parked }),
        batched.releaseRunLease(asked.id, 'w1', { status: 'waiting', nextWakeAt: null }),
        batched.releaseRunLease(stamped.id, 'w1', { status: 'waiting', nextWakeAt: parked }),
        // Not this pod's: left as it is.
        batched.releaseRunLease(lost.id, 'w1', { status: 'waiting', nextWakeAt: null }),
      ]);

      expect(results).toEqual([{ due: false }, { due: true }, { due: true }, { due: false }]);
      expect(await store().getRun(first.id)).toMatchObject({ status: 'waiting', leasedBy: null, nextWakeAt: parked });
      expect(await store().getRun(asked.id)).toMatchObject({ status: 'waiting', leasedBy: null, wakeRequested: false });
      expect((await store().getRun(stamped.id))?.nextWakeAt).toEqual(soon);
      expect(await store().getRun(lost.id)).toMatchObject({ status: 'running', leasedBy: 'w2' });
    });

    test("an id with a comma in it is one id: it resolves nothing, not the two it would split into", async () => {
      const run = await newRun();
      const [a, b] = await store().openInterrupts(
        ['a', 'b'].map((key) => ({ id: InterruptId.forRun(run.id).value, runId: run.id, rootRunId: run.id, tenantId, frameId: null, kind: 'event' as const, key, payload: {} })),
      );
      const { interrupts } = await store().resolveInterrupts({ resolutions: [{ id: `${a!.id},${b!.id}`, resolution: {} }], resolvedBy: null });
      expect(interrupts).toEqual([]);
      expect((await store().getInterrupt(a!.id))?.status).toBe('open');
      expect((await store().getInterrupt(b!.id))?.status).toBe('open');
    });

    test('a plain tool result is resolved in one go only for a tool call of the tenant with no conversation, approval or retry', async () => {
      const run = await newRun();
      const open = (key: string, payload: Record<string, unknown>) => ({ id: InterruptId.forRun(run.id).value, runId: run.id, rootRunId: run.id, tenantId, frameId: null, kind: 'tool_call' as const, key, payload });
      const [plain, chatty, approving, unrecorded] = await store().openInterrupts([
        open('plain', { conversationId: null }),
        open('chatty', { conversationId: 'conv_1' }),
        open('approving', { conversationId: null, awaitingApproval: true }),
        open('unrecorded', {}),
      ]);
      const answer = (id: string, of = tenantId) => store().resolveInterrupts({ resolutions: [{ id, resolution: { outcome: 'success' } }], resolvedBy: 'w', plainToolCallOf: of });

      expect((await answer(plain!.id, 'ten_someone_else')).interrupts).toEqual([]);
      expect((await answer(plain!.id)).interrupts.map((interrupt) => interrupt.id)).toEqual([plain!.id]);
      for (const other of [chatty, approving, unrecorded]) expect((await answer(other!.id)).interrupts).toEqual([]);
      expect((await store().getInterrupt(chatty!.id))?.status).toBe('open');
    });

    test('opening a tool call on a queue offers it in the same write; one awaiting approval waits on its queue, and one off any queue is not on one', async () => {
      const run = await newRun();
      const open = (key: string, payload: Record<string, unknown>) => ({ id: InterruptId.forRun(run.id).value, runId: run.id, rootRunId: run.id, tenantId, frameId: null, kind: 'tool_call' as const, key, payload });
      const { interrupts, offered } = await store().openInterruptsOffering([
        open('ready', { queue: 'q', toolName: 'echo' }),
        open('approval', { queue: 'q', toolName: 'echo', awaitingApproval: true }),
        open('inline', { toolName: 'echo' }),
      ]);
      expect(interrupts).toHaveLength(3);
      expect(offered).toEqual([{ id: interrupts[0]!.id, leaseUntil: null }]);
      const rows = await testDb().execute<{ id: string; queue: string; state: string }>(sql`SELECT id, handout_queue AS queue, handout_state AS state FROM interrupt WHERE handout_state IS NOT NULL ORDER BY key DESC`);
      expect(rows.rows).toEqual([
        { id: interrupts[0]!.id, queue: 'q', state: 'ready' },
        { id: interrupts[1]!.id, queue: 'q', state: 'waiting' },
      ]);

      // Opened again (a retried step): the one already there comes back, not offered again.
      const again = await store().openInterruptsOffering([open('ready', { queue: 'q', toolName: 'echo' })]);
      expect(again).toEqual({ interrupts: [interrupts[0]!], offered: [] });
    });

    test("a tool call the root's overrides now require is written behind an approval, holding nothing; the SQL says what the resolver says", async () => {
      const cases: { approvals: RunApprovals; tool: string }[] = [
        { approvals: { run: { require: '*' } }, tool: 'echo' },
        { approvals: { run: { allow: '*', require: ['echo'] } }, tool: 'echo' },
        { approvals: { run: { allow: ['echo'] }, conversation: { require: '*' } }, tool: 'echo' },
        { approvals: { conversation: { require: ['echo'] } }, tool: 'echo' },
        { approvals: { conversation: { require: ['other'] } }, tool: 'echo' },
        { approvals: { run: { allow: '*' } }, tool: 'echo' },
        { approvals: { run: { require: ['other'] }, conversation: { allow: '*' } }, tool: 'echo' },
      ];
      for (const [index, { approvals, tool }] of cases.entries()) {
        const run = await newRun();
        await store().setTreeApprovals(run.id, 'run', approvals.run ?? null);
        await store().setTreeApprovals(run.id, 'conversation', approvals.conversation ?? null);
        const reservationId = `res_${index}`;
        const { interrupts, offered } = await store().openInterruptsOffering([
          {
            id: InterruptId.forRun(run.id).value,
            runId: run.id,
            rootRunId: run.id,
            tenantId,
            frameId: null,
            kind: 'tool_call',
            key: `call:${index}`,
            payload: { queue: 'q', toolName: tool, awaitingApproval: false },
            hold: { reservationId, heldClaims: [{ key: 'k', meter: 'k', estimate: 1 }], soleHolder: true },
          },
        ]);
        const required = overridesSay(approvals, tool) === 'require';
        const [written] = interrupts;
        expect({ index, gated: written?.payload.awaitingApproval }).toEqual({ index, gated: required });
        expect(written?.reservationId).toBe(required ? null : reservationId);
        expect(written?.heldClaims).toHaveLength(1);
        expect(offered).toHaveLength(required ? 0 : 1);
      }
    });

    test("an override goes to the root and every live run under it, not to one that has finished", async () => {
      const root = await newRun();
      const child = await newRun({ parentRunId: root.id });
      const done = await newRun({ parentRunId: root.id });
      await testDb().execute(sql`UPDATE run SET root_run_id = ${root.id} WHERE id IN (${child.id}, ${done.id})`);
      await testDb().execute(sql`UPDATE run SET status = 'completed' WHERE id = ${done.id}`);
      const grandchild = await newRun({ parentRunId: child.id });

      const { approvals, runIds } = await store().setTreeApprovals(root.id, 'run', { allow: '*' });
      expect(approvals).toEqual({ run: { allow: '*' } });
      expect(new Set(runIds)).toEqual(new Set([root.id, child.id, grandchild.id]));
      expect((await store().getRun(done.id))?.approvals).toBeNull();

      await store().setTreeApprovals(root.id, 'conversation', { require: ['x'] });
      expect((await store().getRun(grandchild.id))?.approvals).toEqual({ run: { allow: '*' }, conversation: { require: ['x'] } });
      await store().setTreeApprovals(root.id, 'run', null);
      await store().setTreeApprovals(root.id, 'conversation', null);
      expect((await store().getRun(child.id))?.approvals).toBeNull();
    });

    test("a child is written with its root's overrides", async () => {
      const root = await newRun();
      await store().setTreeApprovals(root.id, 'run', { require: ['x'] });
      const { run: child } = await store().createRun({ id: RunId.create().value, tenantId, processKind: 'workflow', processName: 'flow', definition: { kind: 'workflow' } as never, input: null, parentRunId: root.id, rootRunId: root.id });
      expect(child.approvals).toEqual({ run: { require: ['x'] } });
    });

    test('a call taken back off its queue is one no worker has: a leased one stays leased', async () => {
      const run = await newRun();
      const open = (key: string) => ({ id: InterruptId.forRun(run.id).value, runId: run.id, rootRunId: run.id, tenantId, frameId: null, kind: 'tool_call' as const, key, payload: { queue: 'q', toolName: 'echo' } });
      const { interrupts } = await store().openInterruptsOffering([open('a'), open('b')]);
      const handOuts = new PostgresToolHandOutStore(new PgUnitOfWork(testDb() as never));
      const [leased] = await handOuts.handOut([interrupts[1]!.id], new Date(Date.now() + 60_000), { in: 'given', pauses: [] });
      expect(leased?.interrupt.id).toBe(interrupts[1]!.id);

      expect(await handOuts.withdraw(interrupts.map((interrupt) => interrupt.id))).toEqual([interrupts[0]!.id]);
      const rows = await testDb().execute<{ key: string; state: string }>(sql`SELECT key, handout_state AS state FROM interrupt ORDER BY key`);
      expect(rows.rows).toEqual([
        { key: 'a', state: 'waiting' },
        { key: 'b', state: 'leased' },
      ]);
    });

    test('a tool call opened with a lease is written handed out, in the one write, and lapses like any other', async () => {
      const run = await newRun();
      const before = Date.now();
      const { interrupts, offered } = await store().openInterruptsOffering([
        { id: InterruptId.forRun(run.id).value, runId: run.id, rootRunId: run.id, tenantId, frameId: null, kind: 'tool_call', key: 'pushed', payload: { queue: 'q', toolName: 'echo' }, leaseMs: 30_000 },
      ]);
      const leaseUntil = must(offered[0]?.leaseUntil, 'a lease');
      expect(leaseUntil.getTime()).toBeGreaterThanOrEqual(before + 29_000);
      const rows = await testDb().execute<{ state: string; handouts: number }>(sql`SELECT handout_state AS state, handouts FROM interrupt WHERE id = ${interrupts[0]!.id}`);
      expect(rows.rows).toEqual([{ state: 'leased', handouts: 1 }]);

      // Never sent (the pod went first): once the lease is up the sweep makes it ready to go out again.
      const lapsed = await new PostgresToolHandOutStore(new PgUnitOfWork(testDb() as never)).takeLapsed(new Date(leaseUntil.getTime() + 1), 10);
      expect(lapsed.map((entry) => entry.interruptId)).toEqual([interrupts[0]!.id]);
    });

    test('an advance that died is found once its lease runs out, and not before', async () => {
      const abandoned = await newRun();
      await store().acquireRunLease(abandoned.id, 'w1', later());
      expect(await due()).not.toContain(abandoned.id);
      await testDb().execute(sql`UPDATE run SET lease_until = now() - interval '1 second' WHERE id = ${abandoned.id}`);
      expect(await due()).toContain(abandoned.id);
    });

    test('a timer the run parked with is due when it passes', async () => {
      const parked = await newRun();
      await store().acquireRunLease(parked.id, 'w1', later());
      await store().releaseRunLease(parked.id, 'w1', { status: 'waiting', nextWakeAt: later() });
      expect(await due()).not.toContain(parked.id);
      await testDb().execute(sql`UPDATE run SET next_wake_at = now() - interval '1 second' WHERE id = ${parked.id}`);
      expect(await due()).toContain(parked.id);
    });
  });

  test('loads a run for planning without its frames’ input and checkpoint', async () => {
    const run = await newRun();
    const { frame } = await store().openFrame({ runId: run.id, tenantId, key: 'k', kind: 'tool', input: { big: 'x'.repeat(1_000) }, leaseMs: 60_000 });
    await store().setFrameCheckpoint(frame.id, { attemptId: 'step_1' });

    const planned = await store().loadRunForPlanning(run.id);
    expect(planned?.frames.map((f) => f.key)).toEqual(['k']);
    expect(planned?.frames[0]).not.toHaveProperty('input');
    expect(planned?.frames[0]).not.toHaveProperty('checkpoint');
    expect(planned?.frames[0]).toMatchObject({ id: frame.id, status: 'running', attempt: 1 });
  });

  test('opening interrupts returns what was written, and for a key already there, the one that was', async () => {
    const run = await newRun();
    const { frame } = await store().openFrame({ runId: run.id, tenantId, key: 'k', kind: 'tool', input: null, leaseMs: 60_000 });
    const open = (id: string, key: string, n: number) => ({ id, runId: run.id, rootRunId: run.id, tenantId, frameId: frame.id, kind: 'tool_call' as const, key, payload: { n } });
    const [first] = await store().openInterrupts([open('int_first', 'tool_call:a', 1)]);
    expect(first).toEqual(must(await store().getInterrupt('int_first')));

    const again = await store().openInterrupts([open('int_second', 'tool_call:a', 2), open('int_third', 'tool_call:b', 3)]);
    expect(again.map((interrupt) => [interrupt.id, interrupt.payload.n])).toEqual([
      ['int_first', 1],
      ['int_third', 3],
    ]);
  });

  test('a resolve closes the interrupt, marks its run due and ends its hand-out, in one go and once', async () => {
    const run = await newRun();
    const { frame } = await store().openFrame({ runId: run.id, tenantId, key: 'k', kind: 'tool', input: null, leaseMs: 60_000 });
    const [one, two] = await store().openInterrupts(
      ['a', 'b'].map((key) => ({ id: InterruptId.forRun(run.id).value, runId: run.id, rootRunId: run.id, tenantId, frameId: frame.id, kind: 'tool_call' as const, key: `tool_call:${key}`, payload: { toolName: 't' } })),
    );
    await testDb().execute(sql`UPDATE interrupt SET handout_state = 'leased', handout_queue = 'q', handout_lease_until = now() + interval '1 minute' WHERE id IN (${one!.id}, ${two!.id})`);
    await testDb().execute(sql`UPDATE run SET next_wake_at = NULL`);

    const answered = await store().resolveInterrupt(one!.id, { outcome: 'success', output: { n: 1 } }, 'worker');
    expect(answered).toEqual(await store().getInterrupt(one!.id));
    expect(answered).toMatchObject({ status: 'resolved', resolution: { outcome: 'success', output: { n: 1 } }, resolvedBy: 'worker' });
    expect(answered?.resolvedAt).toBeInstanceOf(Date);
    expect(await store().resolveInterrupt(one!.id, { outcome: 'success' }, 'late')).toBeNull();

    const {
      interrupts: [batch],
    } = await store().resolveInterrupts({ resolutions: [{ id: two!.id, resolution: { granted: true } }], resolvedBy: null });
    expect(batch).toEqual(must(await store().getInterrupt(two!.id)));
    // Leased to a worker no longer: neither the sweep nor a lease will find them.
    const left = await testDb().execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM interrupt WHERE status = 'open' AND handout_state IS NOT NULL`);
    expect(left.rows[0]?.n).toBe(0);
    expect(await new PostgresToolHandOutStore(new PgUnitOfWork(testDb() as never)).takeLapsed(new Date(Date.now() + 120_000), 10)).toEqual([]);
    const due = await testDb().execute<{ due: boolean }>(sql`SELECT next_wake_at IS NOT NULL AS due FROM run WHERE id = ${run.id}`);
    expect(due.rows[0]?.due).toBe(true);
  });

  test('loads for planning in one query exactly what the separate reads find', async () => {
    const run = await newRun();
    const { frame } = await store().openFrame({ runId: run.id, tenantId, key: 'k', kind: 'tool', input: null, leaseMs: 60_000 });
    await store().finishFrame(frame.id, { status: 'retry_wait', error: { kind: 'x', message: 'm', terminal: false }, nextAttemptAt: new Date(Date.now() + 5_000) });
    await store().openInterrupts([
      { id: InterruptId.forRun(run.id).value, runId: run.id, rootRunId: run.id, tenantId, frameId: frame.id, kind: 'timer', key: 'timer:1', payload: { n: 1 }, dueAt: new Date(Date.now() + 60_000) },
    ]);
    await store().updateRun(run.id, { status: 'waiting', metadata: { a: 1 } });

    const planned = await store().loadRunForPlanning(run.id);
    const state = await store().loadRunState(run.id);
    const { input: _i, checkpoint: _c, ...plannedFrame } = state!.frames[0]!;
    expect(planned?.run).toEqual(state!.run);
    expect(planned?.frames).toEqual([plannedFrame]);
    expect(planned?.interrupts).toEqual(state!.interrupts);
    expect(await store().loadRunForPlanning('run_missing')).toBeNull();
  });

  test("the planning load reads the run's pause, its group's or its tenant's, when asked, and only then", async () => {
    const pauses = new PostgresRunPauseStore(new PgUnitOfWork(testDb() as never), new SystemClock());
    const paused = async (runId: string) => (await store().loadRunForPlanning(runId, { readPause: true }))?.paused;
    const grouped = await newRun({ groupKey: 'batch' });
    const loose = await newRun();
    expect(await paused(grouped.id)).toBe(false);

    await pauses.pause(tenantId, 'batch', null);
    expect(await paused(grouped.id)).toBe(true);
    expect(await paused(loose.id)).toBe(false);
    expect((await store().loadRunForPlanning(grouped.id))?.paused).toBe(false);

    await pauses.pause(tenantId, null, 'operator');
    expect(await paused(loose.id)).toBe(true);
    await pauses.resume(tenantId, null);
    expect(await paused(loose.id)).toBe(false);
    expect(await paused(grouped.id)).toBe(true);
  });

  test("a scoped cancel asks the scope's unfinished runs once, keeping a reason already given, and makes them due", async () => {
    const root = await newRun({ groupKey: 'batch' });
    const child = await newRun({ groupKey: 'batch', parentRunId: root.id });
    const finished = await newRun({ groupKey: 'batch' });
    await store().updateRun(finished.id, { status: 'completed' });
    const outside = await newRun({ groupKey: 'other' });
    await store().updateRun(child.id, { cancelRequestedAt: new Date(), cancelReason: 'earlier' });

    const asked = await store().requestCancelIn(tenantId, 'batch', 'group');
    expect(asked.map((run) => run.id).sort()).toEqual([root.id, child.id].sort());
    expect(must(await store().getRun(root.id)).cancelReason).toBe('group');
    expect(must(await store().getRun(child.id)).cancelReason).toBe('earlier');
    expect(must(await store().getRun(root.id)).nextWakeAt).not.toBeNull();
    expect(must(await store().getRun(outside.id)).cancelRequestedAt).toBeNull();

    expect((await store().markDueIn(tenantId, null)).sort()).toEqual([root.id, child.id, outside.id].sort());
  });
});

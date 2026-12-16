import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { PgUnitOfWork } from '../../src/database/unit-of-work.js';
import type { PauseCheck } from '../../src/harness/application/ports.js';
import type { LeaseOrder } from '../../src/harness/application/tool-hand-outs.js';
import { harnessStore } from '../support/stores.js';
import { PostgresRunPauseStore } from '../../src/harness/infrastructure/postgres/postgres-run-pause-store.js';
import { PostgresToolHandOutStore } from '../../src/harness/infrastructure/postgres/postgres-tool-hand-out-store.js';
import { SystemClock } from '../../src/kernel/index.js';
import { must } from '../harness/support.js';
import { closeTestPool, seedTenant, testDb, truncateAll } from '../support/database.js';

const SQL: PauseCheck = { in: 'sql' };
const OTHER = 'ten_other000000000000000';

describe('postgres tool hand-out store', () => {
  let tenantId: string;
  const uow = () => new PgUnitOfWork(testDb() as never);
  const handOuts = () => new PostgresToolHandOutStore(uow());
  const store = () => harnessStore(uow());
  const later = (ms: number) => new Date(Date.now() + ms);

  /** A run with one open `tool_call` for `tool` on `queue`, offered. */
  async function queued(runId: string, tool = 'read_file', queue = 'files', payload: Record<string, unknown> = {}, priority = 0, groupKey?: string, tenant = tenantId): Promise<string> {
    await store().createRun({ id: runId, tenantId: tenant, processKind: 'workflow', processName: 'flow', definition: { kind: 'workflow' } as never, input: null, priority, groupKey });
    const { frame } = await store().openFrame({ runId, tenantId: tenant, key: 'node:read', kind: 'workflow.tool', input: null, leaseMs: 60_000 });
    const [opened] = await store().openInterrupts([
      {
        id: `int_${runId}`,
        runId,
        rootRunId: runId,
        tenantId: tenant,
        frameId: frame.id,
        kind: 'tool_call',
        key: `tool_call:${runId}`,
        payload: { toolName: tool, queue, input: {}, ...payload },
      },
    ]);
    await handOuts().offer([{ interruptId: opened!.id, tenantId: tenant, queue, toolName: tool }]);
    return opened!.id;
  }

  /** A tenant's lease, or with `tenant: null` the install's across every tenant. */
  const lease = (queue: string | string[] = 'files', options: { tools?: string[]; max?: number; leaseMs?: number; order?: LeaseOrder; pauses?: PauseCheck; tenant?: string | null } = {}) =>
    handOuts().lease({ tenantId: options.tenant === undefined ? tenantId : options.tenant, queues: [queue].flat(), tools: options.tools ?? null, max: options.max ?? 10, leaseUntil: later(options.leaseMs ?? 60_000), now: new Date(), order: options.order ?? 'priority', pauses: options.pauses ?? SQL });

  beforeEach(async () => {
    await truncateAll();
    tenantId = await seedTenant();
  });

  afterAll(async () => {
    await closeTestPool();
  });

  test('leases hand each call to one worker, oldest first, and only the tools asked for', async () => {
    const a = await queued('run_a');
    const b = await queued('run_b', 'write_file');
    const c = await queued('run_c');

    expect(
      (await lease('files', { tools: ['write_file'] })).map((out) => out.interrupt.id),
    ).toEqual([b]);
    const [first, second] = await Promise.all([
      lease('files', { max: 1 }),
      lease('files', { max: 1 }),
    ]);
    expect([...first!, ...second!].map((out) => out.interrupt.id).sort()).toEqual([a, c].sort());
    expect(await lease()).toHaveLength(0);
    expect(first![0]).toMatchObject({ queue: 'files', handout: 1 });
  });

  test('a call deferred to its time is passed over until then, and taken in that order after, not counted as handed out', async () => {
    const a = await queued('run_a');
    const b = await queued('run_b');
    const c = await queued('run_c');
    await lease();
    // Paced: b in a moment, a after it, c now.
    await handOuts().defer([
      { interruptId: a, readyAt: later(400) },
      { interruptId: b, readyAt: later(200) },
    ]);
    await handOuts().requeue([c]);

    expect((await lease()).map((out) => out.interrupt.id)).toEqual([c]);
    expect(await lease()).toHaveLength(0);
    await Bun.sleep(450);
    const due = await lease();
    expect(due.map((out) => out.interrupt.id)).toEqual([b, a]);
    expect(due.map((out) => out.handout)).toEqual([1, 1]);
  });

  test('one lease takes from several queues, and none it did not name', async () => {
    const files = await queued('run_a', 'read_file', 'files');
    const disk = await queued('run_b', 'read_file', 'disk');
    await queued('run_c', 'read_file', 'other');
    expect(
      (await lease(['files', 'disk'])).map((out) => [out.queue, out.interrupt.id]).sort(),
    ).toEqual(
      [
        ['disk', disk],
        ['files', files],
      ].sort(),
    );
    expect(await lease(['files', 'disk'])).toHaveLength(0);
  });

  test("leases take the highest run priority first, oldest first among equals, whichever way the call was offered", async () => {
    const low = await queued('run_low');
    const highOld = await queued('run_high_old', 'read_file', 'files', {}, 7);
    const highNew = await queued('run_high_new', 'read_file', 'files', {}, 7);
    // Offered in the same write as the interrupt opened, not by `offer`.
    await store().createRun({ id: 'run_top', tenantId, processKind: 'workflow', processName: 'flow', definition: { kind: 'workflow' } as never, input: null, priority: 9 });
    const { frame } = await store().openFrame({ runId: 'run_top', tenantId, key: 'node:read', kind: 'workflow.tool', input: null, leaseMs: 60_000 });
    const { offered } = await store().openInterruptsOffering([
      { id: 'int_run_top', runId: 'run_top', rootRunId: 'run_top', tenantId, frameId: frame.id, kind: 'tool_call', key: 'tool_call:run_top', payload: { toolName: 'read_file', queue: 'files', input: {} } },
    ]);
    expect(offered).toEqual([{ id: 'int_run_top', leaseUntil: null }]);

    expect((await lease('files')).map((out) => out.interrupt.id)).toEqual(['int_run_top', highOld, highNew, low]);
  });

  test("`listed` takes the first queue's calls before the next's, each by priority", async () => {
    const urgentLow = await queued('run_a', 'read_file', 'urgent');
    const bulkHigh = await queued('run_b', 'read_file', 'bulk', {}, 9);
    const urgentHigh = await queued('run_c', 'read_file', 'urgent', {}, 5);
    expect((await lease(['urgent', 'bulk'], { max: 1, order: 'listed' })).map((out) => out.interrupt.id)).toEqual([urgentHigh]);
    expect((await lease(['urgent', 'bulk'], { order: 'listed' })).map((out) => out.interrupt.id)).toEqual([urgentLow, bulkHigh]);
  });

  test("a queue is the install's: a lease with no tenant takes every tenant's calls by priority, a tenant's only its own", async () => {
    await seedTenant(OTHER);
    const mine = await queued('run_mine', 'read_file', 'files', {}, 1);
    const theirs = await queued('run_theirs', 'read_file', 'files', {}, 5, undefined, OTHER);
    const theirsLow = await queued('run_theirs_low', 'read_file', 'files', {}, 0, undefined, OTHER);

    expect((await lease('files', { max: 1 })).map((out) => out.interrupt.id)).toEqual([mine]);
    expect((await lease('files', { tenant: null })).map((out) => [out.interrupt.id, out.interrupt.tenantId])).toEqual([
      [theirs, OTHER],
      [theirsLow, OTHER],
    ]);
  });

  test('a lease across queues takes the best of each queue in order, not every ready call, and `listed` still goes by queue', async () => {
    await seedTenant(OTHER);
    const [, , bulk2, bulk3, bulk4] = await Promise.all(Array.from({ length: 5 }, (_, n) => queued(`run_bulk_${n}`, 'read_file', 'bulk', {}, n, undefined, n % 2 ? OTHER : tenantId)));
    const urgent = await queued('run_urgent', 'read_file', 'urgent', {}, 2);

    expect((await lease(['urgent', 'bulk'], { tenant: null, max: 2 })).map((out) => out.interrupt.id)).toEqual([must(bulk4), must(bulk3)]);
    expect((await lease(['urgent', 'bulk'], { tenant: null, max: 2, order: 'listed' })).map((out) => out.interrupt.id)).toEqual([urgent, must(bulk2)]);
  });

  test("a lease with no tenant leaves out every paused tenant's calls and every paused group's, from given pauses or rows", async () => {
    await seedTenant(OTHER);
    const pauses = new PostgresRunPauseStore(new PgUnitOfWork(testDb() as never), new SystemClock());
    const free = await queued('run_free');
    const held = await queued('run_held', 'read_file', 'files', {}, 0, 'held');
    await queued('run_theirs', 'read_file', 'files', {}, 0, undefined, OTHER);
    await pauses.pause(OTHER, null, null);
    await pauses.pause(tenantId, 'held', null);

    const given: PauseCheck = { in: 'given', pauses: await pauses.listAll() };
    expect((await lease('files', { tenant: null, pauses: given })).map((out) => out.interrupt.id)).toEqual([free]);
    await handOuts().requeue([free]);
    expect((await lease('files', { tenant: null })).map((out) => out.interrupt.id)).toEqual([free]);
    await pauses.resume(tenantId, 'held');
    expect((await lease('files', { tenant: null })).map((out) => out.interrupt.id)).toEqual([held]);
  });

  test('a call awaiting a retry or an approval, or already answered, is never handed out', async () => {
    await queued('run_a', 'read_file', 'files', { awaitingRetry: true });
    await queued('run_b', 'read_file', 'files', { awaitingApproval: true });
    const answered = await queued('run_c');
    await store().resolveInterrupt(answered, { outcome: 'success' }, 'someone');
    expect(await lease()).toHaveLength(0);
  });

  test('a lapsed lease makes the call ready again, a renewed one does not, and a closed call is dropped', async () => {
    const quiet = await queued('run_a');
    const busy = await queued('run_b');
    const closed = await queued('run_c');
    await lease('files', { leaseMs: 1_000 });
    expect(await handOuts().renew(tenantId, busy, later(60_000), new Date())).toBe(true);
    expect(
      await handOuts().renew('ten_other000000000000000', busy, later(60_000), new Date()),
    ).toBe(false);
    await store().resolveInterrupt(closed, { outcome: 'success' }, 'someone');

    const lapsed = await handOuts().takeLapsed(later(2_000), 10);
    expect(lapsed).toEqual([
      { interruptId: quiet, tenantId, queue: 'files', toolName: 'read_file' },
    ]);
    const [again] = await lease();
    expect(again).toMatchObject({ handout: 2 });
    expect(again?.interrupt.id).toBe(quiet);
    expect(await handOuts().renew(tenantId, closed, later(60_000), new Date())).toBe(false);
  });

  test('a push hand-out takes only calls still ready, and an answered call is forgotten', async () => {
    const a = await queued('run_a');
    const b = await queued('run_b');
    await lease('files', { max: 1 });
    const handed = await handOuts().handOut([a, b], later(30_000), SQL);
    expect(handed).toHaveLength(1);
    await handOuts().resolved([a, b]);
    expect(await handOuts().handOut([a, b], later(30_000), SQL)).toHaveLength(0);
    expect(await handOuts().takeLapsed(later(60_000), 10)).toEqual([]);
  });

  test("a paused run's calls stay ready, whether the pauses are rows or given: a group's leave the others, a tenant's leave none", async () => {
    const held = await queued('run_held', 'read_file', 'files', {}, 0, 'held');
    const free = await queued('run_free');
    const pauses = new PostgresRunPauseStore(new PgUnitOfWork(testDb() as never), new SystemClock());
    const group = await pauses.pause(tenantId, 'held', null);

    expect((await lease('files', { pauses: { in: 'given', pauses: [group] } })).map((call) => call.interrupt.id)).toEqual([free]);
    await handOuts().requeue([free]);
    expect((await lease('files')).map((call) => call.interrupt.id)).toEqual([free]);
    expect(await handOuts().handOut([held], later(30_000), SQL)).toEqual([]);

    const whole = { ...group, groupKey: null };
    expect(await handOuts().handOut([held], later(30_000), { in: 'given', pauses: [whole] })).toEqual([]);
    expect((await handOuts().handOut([held], later(30_000), { in: 'given', pauses: [] })).map((call) => call.interrupt.id)).toEqual([held]);
  });

  test('a call closed while out (its run cancelled, a deadline) is neither renewed, lapsed nor leased again, with nothing left to clear', async () => {
    const out = await queued('run_a');
    await lease();
    await store().cancelOpenInterrupts('run_a', 'run cancelled');
    expect(await handOuts().renew(tenantId, out, later(60_000), new Date())).toBe(false);
    expect(await handOuts().takeLapsed(later(120_000), 10)).toEqual([]);
    await handOuts().requeue([out]);
    expect(await lease()).toEqual([]);
  });

  test('a renewal after the answer finds the call gone, and an answer after a renewal still closes it', async () => {
    const call = await queued('run_a');
    await lease();
    expect(await handOuts().renew(tenantId, call, later(60_000), new Date())).toBe(true);
    await store().resolveInterrupt(call, { outcome: 'success' }, 'worker');
    expect(await handOuts().renew(tenantId, call, later(60_000), new Date())).toBe(false);
    expect((await store().getInterrupt(call))?.status).toBe('resolved');
  });

  test('a call opened waiting on an approval is offered once approved, and leased then', async () => {
    await store().createRun({ id: 'run_a', tenantId, processKind: 'workflow', processName: 'flow', definition: { kind: 'workflow' } as never, input: null });
    const { frame } = await store().openFrame({ runId: 'run_a', tenantId, key: 'node:read', kind: 'workflow.tool', input: null, leaseMs: 60_000 });
    const { interrupts, offered } = await store().openInterruptsOffering([
      { id: 'int_run_a', runId: 'run_a', rootRunId: 'run_a', tenantId, frameId: frame.id, kind: 'tool_call', key: 'tool_call:run_a', payload: { toolName: 'read_file', queue: 'files', input: {}, awaitingApproval: true } },
    ]);
    const call = interrupts[0]!.id;
    expect(offered).toEqual([]);
    const state = await testDb().execute<{ state: string; queue: string }>(sql`SELECT handout_state AS state, handout_queue AS queue FROM interrupt WHERE id = ${call}`);
    expect(state.rows).toEqual([{ state: 'waiting', queue: 'files' }]);
    expect(await lease()).toEqual([]);
    expect(await handOuts().handOut([call], later(60_000), SQL)).toEqual([]);
    const cleared = must(await store().patchInterruptPayload(call, { awaitingApproval: false }));
    await handOuts().offer([{ interruptId: cleared.id, tenantId, queue: 'files', toolName: 'read_file' }]);
    expect((await lease()).map((out) => out.interrupt.id)).toEqual([call]);
  });

  test('calls leased while they are being answered go to a worker at most once each, and no answered call is out', async () => {
    const calls = await Promise.all(Array.from({ length: 40 }, (_, n) => queued(`run_${n}`)));
    const [leases] = await Promise.all([
      Promise.all(Array.from({ length: 8 }, () => lease('files', { max: 10 }))),
      Promise.all(calls.filter((_, n) => n % 2 === 0).map((id) => store().resolveInterrupt(id, { outcome: 'success' }, 'worker'))),
    ]);
    const handed = leases.flat().map((out) => out.interrupt.id);
    expect(new Set(handed).size).toBe(handed.length);
    // Whatever is still out is open; nothing answered is waiting to lapse.
    const lapsed = await handOuts().takeLapsed(later(120_000), 100);
    const open = await testDb().execute<{ id: string }>(sql`SELECT id FROM interrupt WHERE status = 'open'`);
    expect(lapsed.every((entry) => open.rows.some((row) => row.id === entry.interruptId))).toBe(true);
  });
});

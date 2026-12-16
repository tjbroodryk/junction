import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { PgUnitOfWork } from '../../src/database/unit-of-work.js';
import { harnessStore } from '../support/stores.js';
import { PostgresResourceQueueStore } from '../../src/harness/infrastructure/postgres/postgres-resource-queue-store.js';
import { closeTestPool, seedTenant, testDb, truncateAll } from '../support/database.js';

/** What only Postgres does; what every queue store does is `resource-queue-store-contract.ts`. */
describe('postgres resource queue', () => {
  let tenantId: string;
  const uow = () => new PgUnitOfWork(testDb() as never);
  const queue = () => new PostgresResourceQueueStore(uow());
  const store = () => harnessStore(uow());
  const now = () => new Date();
  const later = (ms: number) => new Date(Date.now() + ms);

  /** A run with one step parked on `key`. */
  async function park(runId: string, key: string, options: { priority?: number; tenant?: string } = {}) {
    const tenant = options.tenant ?? tenantId;
    await store().createRun({
      id: runId,
      tenantId: tenant,
      processKind: 'agent',
      processName: 'agent',
      definition: { kind: 'agent', name: 'agent', model: 'm' } as never,
      input: null,
      priority: options.priority ?? 0,
    });
    const { frame } = await store().openFrame({ runId, tenantId: tenant, key: 'turn:1', kind: 'agent.llm', input: null, leaseMs: 60_000 });
    await store().openInterrupts([
      {
        id: `int_${runId}`,
        runId,
        rootRunId: runId,
        tenantId: tenant,
        frameId: frame.id,
        kind: 'resource',
        key: 'resource:turn:1#1',
        payload: { resourceKey: key, frameKey: 'turn:1', attempt: 1, claims: [{ key, meter: 'api-call', estimate: 3 }] },
      },
    ]);
  }

  beforeEach(async () => {
    await truncateAll();
    tenantId = await seedTenant();
  });

  afterAll(async () => {
    await closeTestPool();
  });

  test('a newcomer behind waiters asks a drain mid-pass to go round again, and otherwise writes nothing', async () => {
    await queue().enqueue('k', now(), now());
    const before = await testDb().execute<{ updated_at: string }>(sql`SELECT updated_at::text FROM resource_queue WHERE resource_key = 'k'`);

    // Nobody holds the key: the drain already coming will see the newcomer.
    await queue().nudge('k', now());
    const untouched = await testDb().execute<{ updated_at: string; drain_requested: boolean }>(
      sql`SELECT updated_at::text, drain_requested FROM resource_queue WHERE resource_key = 'k'`,
    );
    expect(untouched.rows).toEqual([{ updated_at: before.rows[0]!.updated_at, drain_requested: false }]);

    const tags = await queue().acquireDrainLease('k', 'd1', now(), later(30_000));
    await queue().nudge('k', now());
    expect(await queue().release('k', 'd1', tags!, null)).toEqual({ drainRequested: true });
  });

  test('a reservation is held by an open interrupt or by the admit frame of a run still going', async () => {
    await park('run_a', 'k');
    await store().patchInterruptPayload('int_run_a', {}, { reservationId: 'rsv_call' });
    for (const [runId, reservationId, finished] of [['run_w', 'rsv_live', false], ['run_x', 'rsv_done', true]] as const) {
      await store().createRun({ id: runId, tenantId, processKind: 'agent', processName: 'agent', definition: { kind: 'agent', name: 'agent', model: 'm' } as never, input: null });
      const { frame } = await store().openFrame({ runId, tenantId, key: 'run:admit', kind: 'run.admit', input: null, leaseMs: 60_000 });
      await store().finishFrame(frame.id, { status: 'completed', output: { id: reservationId, claims: [] } });
      if (finished) await store().updateRun(runId, { status: 'completed' });
    }

    const held = await store().heldReservations(['rsv_call', 'rsv_live', 'rsv_done', 'rsv_none']);
    expect([...held].sort()).toEqual(['rsv_call', 'rsv_live']);
  });

  test('answers resolve together, each with its own resolution, marking their runs due; one already closed is left out', async () => {
    await park('run_a', 'k');
    await park('run_b', 'k');
    await store().resolveInterrupt('int_run_b', { closed: true }, null, 'cancelled');
    await testDb().execute(sql`UPDATE run SET next_wake_at = NULL`);

    const { interrupts: resolved } = await store().resolveInterrupts({
      resolutions: [
        { id: 'int_run_a', resolution: { reservationId: 'rsv_a' } },
        { id: 'int_run_b', resolution: { reservationId: 'rsv_b' } },
      ],
      resolvedBy: null,
    });

    expect(resolved.map((interrupt) => [interrupt.id, interrupt.status, interrupt.resolution])).toEqual([['int_run_a', 'resolved', { reservationId: 'rsv_a' }]]);
    const due = await testDb().execute<{ id: string }>(sql`SELECT id FROM run WHERE next_wake_at IS NOT NULL ORDER BY id`);
    expect(due.rows.map((row) => row.id)).toEqual(['run_a']);
  });
});

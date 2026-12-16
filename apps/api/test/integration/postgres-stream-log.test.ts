import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { PgUnitOfWork } from '../../src/database/unit-of-work.js';
import type { LoggedChunk } from '../../src/harness/application/stream-log.js';
import { harnessStore } from '../support/stores.js';
import { PostgresStreamLog } from '../../src/harness/infrastructure/postgres/postgres-stream-log.js';
import { RunId, AttemptId } from '../../src/kernel/index.js';
import { closeTestPool, seedTenant, testDb, truncateAll } from '../support/database.js';

/** The run an attempt belongs to only matters to retention; elsewhere any id will do. */
const RUN = 'run_unrelated';

describe('postgres stream log', () => {
  beforeEach(async () => {
    await truncateAll();
  });

  afterAll(async () => {
    await closeTestPool();
  });

  // The harness mints an id per model-call attempt and writes no row of its
  // own for it; the log has to take chunks under that id regardless.
  test('appends and replays chunks for an attempt id with no row of its own', async () => {
    const log = new PostgresStreamLog(new PgUnitOfWork(testDb() as never));
    const attemptId = AttemptId.create().value;
    const chunks: LoggedChunk[] = [
      { seq: 1, chunk: { type: 'start', messageId: 'msg_1' } },
      { seq: 2, chunk: { type: 'text-delta', id: 't0', delta: 'hi' } },
      { seq: 3, chunk: { type: 'finish' } },
    ];
    await log.append(attemptId, RUN, chunks);
    // A retried flush is a no-op, not a second copy.
    await log.append(attemptId, RUN, chunks.slice(1));

    expect(await log.read(attemptId, 0)).toEqual(chunks);
    expect((await log.read(attemptId, 2))?.map((entry) => entry.seq)).toEqual([3]);
    // A log with nothing after the seq, and no log at all, are told apart.
    expect(await log.read(attemptId, 3)).toEqual([]);
    expect(await log.read(AttemptId.create().value, 0)).toBeNull();
  });

  test('keeps one row per attempt however many flushes it takes', async () => {
    const log = new PostgresStreamLog(new PgUnitOfWork(testDb() as never));
    const attemptId = AttemptId.create().value;
    for (let seq = 1; seq <= 5; seq += 1) {
      await log.append(attemptId, RUN, [{ seq, chunk: { type: 'text-delta', id: 't0', delta: String(seq) } }]);
    }

    expect((await log.read(attemptId, 0))?.map((entry) => entry.seq)).toEqual([1, 2, 3, 4, 5]);
    const rows = await testDb().execute<{ count: string; last_seq: number }>(
      sql`SELECT count(*)::text AS count, max(last_seq) AS last_seq FROM stream_log`,
    );
    expect(rows.rows[0]).toEqual({ count: '1', last_seq: 5 });
  });

  test('says each attempt’s last seq without reading its chunks', async () => {
    const log = new PostgresStreamLog(new PgUnitOfWork(testDb() as never));
    const [a, b, none] = [AttemptId.create().value, AttemptId.create().value, AttemptId.create().value];
    await log.append(a, RUN, [{ seq: 1, chunk: { type: 'start' } }, { seq: 2, chunk: { type: 'finish' } }]);
    await log.append(b, RUN, [{ seq: 1, chunk: { type: 'start' } }]);

    expect(await log.lastSeqs([a, b, none])).toEqual(new Map([[a, 2], [b, 1]]));
  });

  test('prunes old attempts of finished runs, oldest first, and keeps a run still going', async () => {
    const log = new PostgresStreamLog(new PgUnitOfWork(testDb() as never));
    const store = harnessStore(new PgUnitOfWork(testDb() as never));
    const tenantId = await seedTenant();
    const newRun = async () =>
      (await store.createRun({ id: RunId.create().value, tenantId, processKind: 'agent', processName: 'agent', definition: { kind: 'agent' } as never, input: null })).run;
    const [done, waiting] = [await newRun(), await newRun()];
    await testDb().execute(sql`UPDATE run SET status = 'completed' WHERE id = ${done.id}`);
    await testDb().execute(sql`UPDATE run SET status = 'waiting' WHERE id = ${waiting.id}`);

    const [old, older, waitingStep, fresh] = [AttemptId.create().value, AttemptId.create().value, AttemptId.create().value, AttemptId.create().value];
    for (const attemptId of [old, older, fresh]) await log.append(attemptId, done.id, [{ seq: 1, chunk: { type: 'start' } }]);
    await log.append(waitingStep, waiting.id, [{ seq: 1, chunk: { type: 'start' } }]);
    await testDb().execute(sql`UPDATE stream_log SET updated_at = now() - interval '2 days' WHERE attempt_id IN (${old}, ${waitingStep})`);
    await testDb().execute(sql`UPDATE stream_log SET updated_at = now() - interval '3 days' WHERE attempt_id = ${older}`);
    const cut = new Date(Date.now() - 24 * 60 * 60_000);
    const kept = async () => [...(await log.lastSeqs([old, older, waitingStep, fresh])).keys()].sort();

    expect(await log.prune(cut, 1)).toBe(1);
    expect(await kept()).toEqual([old, waitingStep, fresh].sort());
    expect(await log.prune(cut, 10)).toBe(1);
    expect(await kept()).toEqual([waitingStep, fresh].sort());

    // Once the run that was waiting finishes, its old turns go too.
    await testDb().execute(sql`UPDATE run SET status = 'completed' WHERE id = ${waiting.id}`);
    expect(await log.prune(cut, 10)).toBe(1);
    expect(await kept()).toEqual([fresh]);
  });
});

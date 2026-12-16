import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { PostgresRunWatcherRegistry } from '../../src/harness/infrastructure/postgres/postgres-run-watcher-registry.js';
import { closeTestPool, testDb, truncateAll } from '../support/database.js';

describe('postgres run watchers', () => {
  const watchers = () => new PostgresRunWatcherRegistry(testDb() as never);
  const elsewhere = async (podId: string, runIds: string[]) => (await watchers().watchersElsewhere(podId, runIds)).sort();

  beforeEach(truncateAll);
  afterAll(closeTestPool);

  test('names the other pods following a run, once each, until they release it', async () => {
    await watchers().heartbeat('pod_a', ['run_1', 'run_2'], 30_000);
    await watchers().heartbeat('pod_b', ['run_2'], 30_000);

    expect(await elsewhere('pod_a', ['run_1'])).toEqual([]);
    expect(await elsewhere('pod_c', ['run_1'])).toEqual(['pod_a']);
    expect(await elsewhere('pod_c', ['run_1', 'run_2'])).toEqual(['pod_a', 'pod_b']);
    expect(await elsewhere('pod_a', ['run_2', 'run_3'])).toEqual(['pod_b']);

    await watchers().release('pod_a', ['run_1']);
    expect(await elsewhere('pod_c', ['run_1'])).toEqual([]);
    expect(await elsewhere('pod_c', ['run_2'])).toEqual(['pod_a', 'pod_b']);
  });

  test('a watch that stops heartbeating lapses, and prune clears it', async () => {
    await watchers().heartbeat('pod_a', ['run_1'], 30_000);
    await testDb().execute(sql`UPDATE run_watcher SET expires_at = now() - interval '1 second'`);

    expect(await elsewhere('pod_b', ['run_1'])).toEqual([]);
    expect(await watchers().prune()).toBe(1);

    // A heartbeat after lapsing brings it back.
    await watchers().heartbeat('pod_a', ['run_1'], 30_000);
    expect(await elsewhere('pod_b', ['run_1'])).toEqual(['pod_a']);
  });
});

import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { PgUnitOfWork } from '../../src/database/unit-of-work.js';
import { harnessStore } from '../support/stores.js';
import { PostgresWakeDedupe } from '../../src/harness/infrastructure/postgres/postgres-wake-dedupe.js';
import { closeTestPool, testDb, truncateAll } from '../support/database.js';

describe('across pods', () => {
  const store = () => harnessStore(new PgUnitOfWork(testDb() as never));
  const dedupe = () => new PostgresWakeDedupe(testDb() as never);

  beforeEach(truncateAll);
  afterAll(closeTestPool);

  test('one pod holds the sweep until its lease lapses, and keeps it while it renews', async () => {
    expect(await store().acquireSweepLease('pod_a', 200)).toBe(true);
    expect(await store().acquireSweepLease('pod_b', 200)).toBe(false);
    expect(await store().acquireSweepLease('pod_a', 200)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(await store().acquireSweepLease('pod_b', 200)).toBe(true);
    expect(await store().acquireSweepLease('pod_a', 200)).toBe(false);
  });

  test('a delayed wake is taken once, from any pod, until it is released or pruned', async () => {
    const due = new Date(Date.now() + 60_000);
    expect(await dedupe().take('run_1:retry:1', due)).toBe(true);
    expect(await dedupe().take('run_1:retry:1', due)).toBe(false);
    await dedupe().release('run_1:retry:1');
    expect(await dedupe().take('run_1:retry:1', due)).toBe(true);

    expect(await dedupe().prune(new Date(due.getTime() - 1))).toBe(0);
    expect(await dedupe().prune(new Date(due.getTime() + 1))).toBe(1);
    expect(await dedupe().take('run_1:retry:1', due)).toBe(true);
  });
});

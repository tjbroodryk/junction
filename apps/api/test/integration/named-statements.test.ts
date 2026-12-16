import { afterAll, describe, expect, test } from 'bun:test';
import { databasePool } from '../../src/database/database.module.js';
import { TEST_URL } from '../support/database.js';

/**
 * Statements go named, so a connection plans each once and runs a generic
 * plan after. What makes that worth having is the locks a planned read
 * takes, so that is what this looks at.
 */
describe('named statements with generic plans', () => {
  const pool = databasePool(TEST_URL, { max: 1, synchronousCommit: 'off', pooler: 'none' });

  afterAll(async () => {
    await pool.end();
  });

  test('a statement is prepared once on its connection and run as a generic plan, with object or string queries', async () => {
    for (let i = 0; i < 3; i += 1)
      await pool.query({ text: 'SELECT id FROM run WHERE id = $1', values: [`run_${i}`] });
    await pool.query('SELECT id FROM frame WHERE id = $1', ['frm_x']);
    const prepared = await pool.query<{
      statement: string;
      generic_plans: string;
      custom_plans: string;
    }>(
      `SELECT statement, generic_plans::text, custom_plans::text FROM pg_prepared_statements WHERE statement LIKE 'SELECT id FROM %' ORDER BY statement`,
    );
    expect(prepared.rows).toEqual([
      { statement: 'SELECT id FROM frame WHERE id = $1', generic_plans: '1', custom_plans: '0' },
      { statement: 'SELECT id FROM run WHERE id = $1', generic_plans: '3', custom_plans: '0' },
    ]);
    expect(
      (await pool.query<{ plan_cache_mode: string }>('SHOW plan_cache_mode')).rows[0]
        ?.plan_cache_mode,
    ).toBe('force_generic_plan');
  });

  test("a read by a cached plan locks only the indexes it uses, not every one of the table's", async () => {
    const client = await pool.connect();
    try {
      const locks = async () => {
        await client.query('BEGIN');
        await client.query({ text: 'SELECT id FROM run WHERE id = $1', values: ['run_x'] });
        const held = await client.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM pg_locks l JOIN pg_class c ON c.oid = l.relation WHERE l.pid = pg_backend_pid() AND c.relname LIKE 'run%' AND c.relname <> 'run_watcher'`,
        );
        await client.query('COMMIT');
        return Number(held.rows[0]?.n);
      };
      // Planned: the table and every one of its indexes. From the cached plan: the table and its primary key.
      const all = Number(
        (
          await client.query<{ n: string }>(
            `SELECT count(*)::text AS n FROM pg_index i JOIN pg_class t ON t.oid = i.indrelid WHERE t.relname = 'run'`,
          )
        ).rows[0]?.n,
      );
      await locks();
      expect(await locks()).toBeLessThan(all);
      expect(await locks()).toBeLessThanOrEqual(2);
    } finally {
      client.release();
    }
  });
});

/**
 * Behind a transaction-mode pooler nothing is named, and nothing is set at
 * startup. An unnamed statement is planned on every call, generic or not,
 * and planning is what locks every index. So the lock saving above is lost
 * here; this pins down that it is.
 */
describe('unnamed statements, for a transaction-mode pooler', () => {
  const pool = databasePool(TEST_URL, { max: 1, synchronousCommit: 'off', pooler: 'transaction' });

  afterAll(async () => {
    await pool.end();
  });

  test('nothing is prepared, nothing is sent at startup, and a read locks every index of its table', async () => {
    await pool.query({ text: 'SELECT id FROM run WHERE id = $1', values: ['run_x'] });
    const prepared = await pool.query<{ n: string }>(`SELECT count(*)::text AS n FROM pg_prepared_statements`);
    expect(prepared.rows[0]?.n).toBe('0');
    const client = await pool.connect();
    try {
      // Even forced generic, an unnamed statement is planned, and so locks, each time.
      await client.query('SET plan_cache_mode = force_generic_plan');
      await client.query('BEGIN');
      await client.query({ text: 'SELECT id FROM run WHERE id = $1', values: ['run_x'] });
      const held = await client.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM pg_locks l JOIN pg_class c ON c.oid = l.relation WHERE l.pid = pg_backend_pid() AND c.relname LIKE 'run%' AND c.relname <> 'run_watcher'`,
      );
      await client.query('COMMIT');
      const all = await client.query<{ n: string }>(`SELECT count(*)::text AS n FROM pg_index i JOIN pg_class t ON t.oid = i.indrelid WHERE t.relname = 'run'`);
      expect(Number(held.rows[0]?.n)).toBe(Number(all.rows[0]?.n) + 1);
    } finally {
      client.release();
    }
  });
});

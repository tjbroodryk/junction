import { sql, type SQL } from 'drizzle-orm';

/**
 * True for the run aliased `alias` when its tenant or its group is paused:
 * `pausedBy` as SQL, for the queries that hand out work.
 */
export function pausedRun(alias: string): SQL {
  const run = sql.raw(alias);
  return sql`EXISTS (
    SELECT 1 FROM run_pause p
    WHERE p.tenant_id = ${run}.tenant_id AND (p.group_key IS NULL OR p.group_key = ${run}.group_key)
  )`;
}

import { sql, type SQL } from 'drizzle-orm';

/**
 * Rows of a run's table (`frame`, `interrupt`) by id: `alias.id` among
 * `ids`, and `alias.run_id` among their runs as well when every id carries
 * one (`FrameId.runOf`, `InterruptId.runOf`). Naming the run costs nothing on
 * a plain table; on one an operator has partitioned by run
 * (`docs/partitioning.md`) it is what lets Postgres go to the partitions those
 * runs are in rather than every partition's index. An id made up elsewhere,
 * such as a test's, names no run, and is found by id alone.
 *
 * Both as one array parameter, so the statement is the same whatever the
 * number of ids.
 */
export function byIds(alias: string, ids: readonly string[], runOf: (id: string) => string | null): SQL {
  const column = (name: string) => sql.raw(`${alias}.${name}`);
  const byId = sql`${column('id')} = ANY(${textArray(ids)}::text[])`;
  const runs = ids.map(runOf);
  if (runs.some((runId) => runId === null)) return byId;
  return sql`${column('run_id')} = ANY(${textArray([...new Set(runs as string[])])}::text[]) AND ${byId}`;
}

/**
 * A Postgres array literal, each element quoted: ids can come from callers
 * (a worker's answer names its call), and one with a comma or a brace in it
 * must stay one element, not become two.
 */
export function textArray(values: readonly string[]): string {
  return `{${values.map((value) => `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`).join(',')}}`;
}

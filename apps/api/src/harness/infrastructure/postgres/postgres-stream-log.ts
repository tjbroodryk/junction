import { Inject, Injectable } from '@nestjs/common';
import type { UIMessageChunk } from 'ai';
import { sql } from 'drizzle-orm';
import { UNIT_OF_WORK, type UnitOfWork } from '../../../database/unit-of-work.js';
import { Metrics } from '../../../observability/metrics.js';
import type { LoggedChunk, StreamLog } from '../../application/stream-log.js';
import { TERMINAL_RUN_STATUSES } from '../../domain/run.js';

/** The `stream_log` table. Readers are woken by the `stream.appended` signal the executor sends after each flush. */
@Injectable()
export class PostgresStreamLog implements StreamLog {
  constructor(@Inject(UNIT_OF_WORK) private readonly uow: UnitOfWork) {}

  async append(attemptId: string, runId: string, chunks: LoggedChunk[]): Promise<void> {
    if (chunks.length === 0) return;
    const json = JSON.stringify(chunks);
    const lastSeq = Math.max(...chunks.map((entry) => entry.seq));
    const startedAt = performance.now();
    // Only chunks above the row's `last_seq` are added, so a retried flush
    // appends nothing.
    await this.uow.queryable
      .execute(sql`
INSERT INTO stream_log (attempt_id, run_id, chunks, last_seq)
VALUES (${attemptId}, ${runId}, ${json}::jsonb, ${lastSeq})
ON CONFLICT (attempt_id) DO UPDATE SET
  chunks = stream_log.chunks || COALESCE((
    SELECT jsonb_agg(entry ORDER BY (entry ->> 'seq')::int)
    FROM jsonb_array_elements(EXCLUDED.chunks) AS entry
    WHERE (entry ->> 'seq')::int > stream_log.last_seq
  ), '[]'::jsonb),
  last_seq = GREATEST(stream_log.last_seq, EXCLUDED.last_seq),
  updated_at = now()
`)
      .catch((error: unknown) => {
        Metrics.StreamFlushDuration.observe({ outcome: 'error' }, (performance.now() - startedAt) / 1_000);
        throw error;
      });
    Metrics.StreamFlushDuration.observe({ outcome: 'ok' }, (performance.now() - startedAt) / 1_000);
    for (const { chunk } of chunks) Metrics.StreamPartsWritten.inc({ type: partType(chunk.type) });
  }

  async read(attemptId: string, afterSeq: number): Promise<LoggedChunk[] | null> {
    // No rows: no log for the attempt. One row with a null seq: a log with nothing after `afterSeq`.
    const result = await this.uow.queryable.execute<{ seq: number | null; chunk: UIMessageChunk | null }>(sql`
SELECT e.seq, e.chunk
FROM stream_log
LEFT JOIN LATERAL (
  SELECT (entry ->> 'seq')::int AS seq, entry -> 'chunk' AS chunk
  FROM jsonb_array_elements(stream_log.chunks) AS entry
  WHERE (entry ->> 'seq')::int > ${afterSeq}
) e ON true
WHERE stream_log.attempt_id = ${attemptId}
ORDER BY 1
`);
    if (result.rows.length === 0) return null;
    return result.rows.flatMap((row) => (row.seq === null || row.chunk === null ? [] : [{ seq: Number(row.seq), chunk: row.chunk }]));
  }

  async lastSeqs(attemptIds: string[]): Promise<Map<string, number>> {
    if (attemptIds.length === 0) return new Map();
    const result = await this.uow.queryable.execute<{ attempt_id: string; last_seq: number }>(sql`
SELECT attempt_id, last_seq FROM stream_log WHERE attempt_id = ANY(${`{${attemptIds.join(',')}}`}::text[])
`);
    return new Map(result.rows.map((row) => [row.attempt_id, Number(row.last_seq)]));
  }

  async prune(before: Date, limit: number): Promise<number> {
    // No run row (one deleted, or an attempt logged before `run_id` was): age alone.
    const result = await this.uow.queryable.execute(sql`
DELETE FROM stream_log WHERE attempt_id IN (
  SELECT s.attempt_id FROM stream_log s
  LEFT JOIN run r ON r.id = s.run_id
  WHERE s.updated_at < ${before.toISOString()}::timestamptz
    AND (r.id IS NULL OR r.status = ANY(${`{${TERMINAL_RUN_STATUSES.join(',')}}`}::text[]))
  ORDER BY s.updated_at
  LIMIT ${limit}
)
`);
    return result.rowCount ?? 0;
  }
}

/** A part's type as a metric label. A `data-<name>` part's name is the caller's, so they count together. */
function partType(type: string): string {
  return type.startsWith('data-') ? 'data' : type;
}

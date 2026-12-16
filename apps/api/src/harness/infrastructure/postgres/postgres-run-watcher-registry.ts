import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { DATABASE, type Database } from '../../../database/database.module.js';
import type { RunWatcherRegistry } from '../../application/ports.js';

/** Expiry is the database's `now()`, never a pod's clock, so skew between pods cannot keep a dead watcher alive. */
@Injectable()
export class PostgresRunWatcherRegistry implements RunWatcherRegistry {
  constructor(@Inject(DATABASE) private readonly db: Database) {}

  async heartbeat(podId: string, runIds: string[], ttlMs: number): Promise<void> {
    if (runIds.length === 0) return;
    await this.db.execute(sql`
      INSERT INTO run_watcher (run_id, pod_id, expires_at)
      SELECT run_id, ${podId}, now() + make_interval(secs => ${ttlMs / 1000})
      FROM unnest(${`{${runIds.join(',')}}`}::text[]) AS run_id
      ON CONFLICT (run_id, pod_id) DO UPDATE SET expires_at = EXCLUDED.expires_at
    `);
  }

  async release(podId: string, runIds: string[]): Promise<void> {
    if (runIds.length === 0) return;
    await this.db.execute(sql`
      DELETE FROM run_watcher WHERE pod_id = ${podId} AND run_id = ANY(${`{${runIds.join(',')}}`}::text[])
    `);
  }

  async watchersElsewhere(podId: string, runIds: string[]): Promise<string[]> {
    if (runIds.length === 0) return [];
    const result = await this.db.execute<{ pod_id: string }>(sql`
      SELECT DISTINCT pod_id FROM run_watcher
      WHERE run_id = ANY(${`{${runIds.join(',')}}`}::text[]) AND pod_id <> ${podId} AND expires_at > now()
    `);
    return result.rows.map((row) => row.pod_id);
  }

  async prune(): Promise<number> {
    const result = await this.db.execute(sql`DELETE FROM run_watcher WHERE expires_at < now()`);
    return result.rowCount ?? 0;
  }
}

import { Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import pg from 'pg';
import type { Database } from '../../../database/database.module.js';
import type { LivenessEvents, RegisteredPod, PodLiveness } from '../../application/liveness.js';

/** The first half of every pod's advisory lock, so they cannot collide with any other use of advisory locks. "cruc". */
const NAMESPACE = 0x63727563;

/**
 * Liveness from a Postgres session lock.
 *
 * Each pod opens one connection of its own and takes
 * `pg_advisory_lock(NAMESPACE, key)` on it, with a key from the
 * `pod_lock_key` sequence. Postgres releases a session lock the moment the
 * session ends, so a pod is alive exactly while its lock shows as granted
 * in `pg_locks`, and every other pod can see that with one query.
 *
 * A pod that exits or crashes closes its socket and the lock goes at
 * once. A host that vanishes takes as long as TCP takes to notice, which the
 * session's keepalive settings bound to about 25 seconds.
 *
 * The connection must reach Postgres itself. Through a transaction-mode
 * pooler the session is not this pod's, and neither is the lock.
 */
export class PostgresPodLiveness implements PodLiveness {
  readonly kind = 'postgres';
  readonly watches = true;
  private readonly logger = new Logger(PostgresPodLiveness.name);
  private client: pg.Client | null = null;
  private stopping = false;
  private reconnectDelayMs = 1_000;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly connectionString: string,
    private readonly db: Database,
  ) {}

  async start(podId: string, events: LivenessEvents): Promise<Record<string, unknown>> {
    this.stopping = false;
    await this.close();
    const client = new pg.Client({ connectionString: this.connectionString, keepAlive: true, application_name: `junction liveness ${podId}` });
    // Before connect: a failed connect also emits, and the caller retries it.
    client.on('error', (error) => this.logger.warn(`liveness connection error: ${String(error)}`));
    await client.connect();
    try {
      // How long the server waits on a silent client before ending its session, and so its lock.
      await client.query('SET tcp_keepalives_idle = 10; SET tcp_keepalives_interval = 5; SET tcp_keepalives_count = 3');
      const { rows } = await client.query<{ key: number }>("SELECT nextval('pod_lock_key')::int AS key");
      const key = rows[0]?.key;
      if (key === undefined) throw new Error('pod_lock_key returned no key');
      await client.query('SELECT pg_advisory_lock($1, $2)', [NAMESPACE, key]);
      client.on('end', () => this.dropped(client, podId, events));
      this.client = client;
      this.reconnectDelayMs = 1_000;
      return { lockKey: key };
    } catch (error) {
      await client.end().catch(() => undefined);
      throw error;
    }
  }

  async departed(pods: readonly RegisteredPod[]): Promise<string[]> {
    const keyed = pods.filter((pod) => Number.isInteger(pod.meta.lockKey));
    if (keyed.length === 0) return [];
    const keys = keyed.map((pod) => Number(pod.meta.lockKey));
    // pg_locks covers the cluster; the database filter keeps a test database's pods out of a dev one's.
    const result = await this.db.execute<{ key: number }>(sql`
      SELECT objid::int AS key FROM pg_locks
      WHERE locktype = 'advisory' AND granted AND objsubid = 2
        AND classid = ${NAMESPACE}::oid
        AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
        AND objid::int = ANY(${`{${keys.join(',')}}`}::int[])`);
    const held = new Set(result.rows.map((row) => Number(row.key)));
    return keyed.filter((pod) => !held.has(Number(pod.meta.lockKey))).map((pod) => pod.id);
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    await this.close();
  }

  private async close(): Promise<void> {
    const client = this.client;
    this.client = null;
    await client?.end().catch(() => undefined);
  }

  /** The session ended under us, and with it the lock: this pod may be reaped any moment now. */
  private dropped(client: pg.Client, podId: string, events: LivenessEvents): void {
    if (this.stopping || this.client !== client) return;
    this.client = null;
    events.lost();
    const again = () => {
      this.reconnectTimer = null;
      if (this.stopping) return;
      this.start(podId, events).then(
        (meta) => events.restored(meta),
        (error: unknown) => {
          this.logger.warn(`liveness reconnect failed: ${String(error)}`);
          this.reconnectDelayMs = Math.min(this.reconnectDelayMs * 2, 30_000);
          this.reconnectTimer = setTimeout(again, this.reconnectDelayMs);
        },
      );
    };
    this.reconnectTimer = setTimeout(again, this.reconnectDelayMs);
  }
}

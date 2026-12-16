import { Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import type { Database } from '../../../database/database.module.js';
import type { LivenessEvents, RegisteredPod, PodLiveness } from '../../application/liveness.js';

export interface HeartbeatLivenessOptions {
  /** How long a pod's row outlives its last beat. A dead pod is noticed this long after it died, plus a check. */
  ttlMs: number;
}

/**
 * Liveness from a row each pod beats, for a database reached through a
 * transaction-mode pooler, where no session is a pod's own.
 *
 * The Redis liveness's shape on a table: each pod writes `pod_heartbeat`
 * with a token of its own and beats it (`beat_at = now()`) four times a
 * TTL, on whichever pooled connection it gets. A pod is alive while its row
 * holds its token and was beaten within the TTL, by the database's clock,
 * so pods' clocks do not matter.
 *
 * Taking a pod as gone is a claim: one conditional UPDATE clears the token of
 * the stale rows, so of the pods checking at once exactly one is told each
 * pod has gone. A claimed row's `beat_at` is set to now, so if its reaper
 * dies halfway the row is stale again a TTL later and claimed again, as the
 * `Reaper` expects. A pod that was only stalled finds its token gone at its
 * next beat, is told it lost its liveness, and proves itself again under a
 * new one.
 *
 * A watcher whose own row is not fresh claims nothing: it may be the one
 * that stalled, or the database may be behind, and either way it cannot
 * tell a dead pod from its own lateness.
 */
export class PostgresHeartbeatLiveness implements PodLiveness {
  readonly kind = 'heartbeat';
  readonly watches = true;
  private readonly logger = new Logger(PostgresHeartbeatLiveness.name);
  private podId: string | null = null;
  private token: string | null = null;
  private provenAt = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;

  constructor(
    private readonly db: Database,
    private readonly options: HeartbeatLivenessOptions,
  ) {}

  async start(podId: string, events: LivenessEvents): Promise<Record<string, unknown>> {
    await this.stop();
    const meta = await this.prove(podId);
    this.podId = podId;
    this.timer = setInterval(() => void this.tick(events), Math.max(250, Math.floor(this.options.ttlMs / 4)));
    return meta;
  }

  async departed(pods: readonly RegisteredPod[]): Promise<string[]> {
    if (!this.podId || !this.token) {
      return [];
    }
    const tokened = pods.filter((pod) => typeof pod.meta.token === 'string');
    if (tokened.length === 0) {
      return [];
    }
    const asked = JSON.stringify(tokened.map((pod) => ({ pod_id: pod.id, token: String(pod.meta.token) })));
    const ttl = sql`make_interval(secs => ${this.options.ttlMs / 1000})`;
    // Besides the claimed, two are gone with nothing to claim: a pod with no
    // row (pruned, or removed by hand), and one whose row holds another token,
    // which proved itself again after losing its liveness and so has already
    // handed its steps over. The Reaper's fencing covers two reaping those.
    const result = await this.db.execute<{ pod_id: string }>(sql`
      WITH me AS (
        SELECT 1 FROM pod_heartbeat WHERE pod_id = ${this.podId} AND token = ${this.token} AND beat_at > now() - ${ttl}
      ), asked AS (
        SELECT * FROM jsonb_to_recordset(${asked}::jsonb) AS a(pod_id text, token text)
      ), claimed AS (
        UPDATE pod_heartbeat h SET token = NULL, beat_at = now()
        FROM asked
        WHERE h.pod_id = asked.pod_id AND (h.token = asked.token OR h.token IS NULL)
          AND h.beat_at < now() - ${ttl} AND EXISTS (SELECT 1 FROM me)
        RETURNING h.pod_id
      ), pruned AS (
        -- Pods long reaped or stopped, whose registrations are gone: a live one beats every few seconds.
        -- Not the asked ones, which the claim may be updating: one statement must not change a row twice.
        DELETE FROM pod_heartbeat WHERE beat_at < now() - interval '1 hour' AND pod_id NOT IN (SELECT pod_id FROM asked)
      )
      SELECT pod_id FROM claimed
      UNION ALL
      SELECT asked.pod_id FROM asked LEFT JOIN pod_heartbeat h ON h.pod_id = asked.pod_id
      WHERE EXISTS (SELECT 1 FROM me) AND (h.pod_id IS NULL OR h.token <> asked.token)
    `);
    return result.rows.map((row) => row.pod_id);
  }

  async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
    }
    this.timer = null;
    const podId = this.podId;
    const token = this.token;
    this.podId = null;
    this.token = null;
    if (!podId || !token) {
      return;
    }
    // Stale at once rather than after the TTL, so the next check claims it.
    await this.db.execute(sql`UPDATE pod_heartbeat SET beat_at = '-infinity' WHERE pod_id = ${podId} AND token = ${token}`).catch(() => undefined);
  }

  private async prove(podId: string): Promise<Record<string, unknown>> {
    const token = crypto.randomUUID();
    await this.db.execute(sql`
      INSERT INTO pod_heartbeat (pod_id, token, beat_at) VALUES (${podId}, ${token}, now())
      ON CONFLICT (pod_id) DO UPDATE SET token = EXCLUDED.token, beat_at = EXCLUDED.beat_at
    `);
    this.token = token;
    this.provenAt = Date.now();
    return { token };
  }

  private async tick(events: LivenessEvents): Promise<void> {
    const podId = this.podId;
    if (!podId || this.ticking) {
      return;
    }
    this.ticking = true;
    try {
      if (this.token) {
        const beaten = await this.db.execute(sql`UPDATE pod_heartbeat SET beat_at = now() WHERE pod_id = ${podId} AND token = ${this.token}`);
        if ((beaten.rowCount ?? 0) > 0) {
          this.provenAt = Date.now();
          return;
        }
        // Claimed by another pod, which is reaping this one's work now.
        this.token = null;
        events.lost();
      }
      events.restored(await this.prove(podId));
    } catch (error) {
      // Unreachable for longer than the TTL: others may claim this pod now.
      if (this.token && Date.now() - this.provenAt > this.options.ttlMs) {
        this.token = null;
        events.lost();
      }
      this.logger.warn(`heartbeat failed: ${String(error)}`);
    } finally {
      this.ticking = false;
    }
  }
}

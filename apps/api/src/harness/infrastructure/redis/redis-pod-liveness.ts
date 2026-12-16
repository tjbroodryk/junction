import { Logger } from '@nestjs/common';
import { redisKeys } from '../../../redis-keys.js';
import type { RedisClient } from '../../../redis.module.js';
import type { LivenessEvents, RegisteredPod, PodLiveness } from '../../application/liveness.js';

export interface RedisPodLivenessOptions {
  prefix?: string;
  /** How long a pod's key outlives its last refresh. A dead pod is noticed this long after it died. */
  ttlMs?: number;
}

/** Extends the key only while it still holds this pod's token: one that expired is not quietly brought back. */
const REFRESH = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('PEXPIRE', KEYS[1], ARGV[2])
end
return 0`;

/**
 * Liveness from a Redis key with a TTL.
 *
 * Each pod sets `<prefix>:{pod}:<id>` to a token of its own and refreshes
 * it several times a TTL. A pod is alive while its key holds its token.
 * Unlike a session lock this does not end with the connection, so a crash is
 * noticed when the key expires rather than at once; in exchange it works
 * through anything that speaks Redis, and needs no session to Postgres.
 *
 * A pod that finds its key gone (it stalled past the TTL, or Redis lost
 * it) is told it lost its liveness, and proves itself again under a new
 * token. A watcher whose own key is missing cannot tell a dead pod from a
 * Redis that lost everything, so it reports nobody gone.
 */
export class RedisPodLiveness implements PodLiveness {
  readonly kind = 'redis';
  readonly watches = true;
  private readonly logger = new Logger(RedisPodLiveness.name);
  private readonly prefix: string;
  private readonly ttlMs: number;
  private podId: string | null = null;
  private token: string | null = null;
  private provenAt = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;

  constructor(
    private readonly redis: RedisClient,
    options: RedisPodLivenessOptions,
  ) {
    this.prefix = options.prefix ?? 'junction';
    this.ttlMs = options.ttlMs ?? 6_000;
  }

  keyOf(podId: string): string {
    return redisKeys(this.prefix).pod(podId);
  }

  async start(podId: string, events: LivenessEvents): Promise<Record<string, unknown>> {
    await this.stop();
    const meta = await this.prove(podId);
    this.podId = podId;
    this.timer = setInterval(() => void this.tick(events), Math.max(250, Math.floor(this.ttlMs / 4)));
    return meta;
  }

  async departed(pods: readonly RegisteredPod[]): Promise<string[]> {
    if (!this.podId || !this.token) return [];
    const tokened = pods.filter((pod) => typeof pod.meta.token === 'string');
    if (tokened.length === 0) return [];
    const [own, ...values] = await this.redis.mget(this.keyOf(this.podId), ...tokened.map((pod) => this.keyOf(pod.id)));
    if (own !== this.token) return [];
    return tokened.filter((pod, i) => values[i] !== pod.meta.token).map((pod) => pod.id);
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    const podId = this.podId;
    const token = this.token;
    this.podId = null;
    this.token = null;
    // Gone at once rather than after the TTL, when it is still ours to remove.
    if (podId && token) await this.redis.eval(`if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0`, 1, this.keyOf(podId), token).catch(() => undefined);
  }

  private async prove(podId: string): Promise<Record<string, unknown>> {
    const token = crypto.randomUUID();
    await this.redis.set(this.keyOf(podId), token, 'PX', this.ttlMs);
    this.token = token;
    this.provenAt = Date.now();
    return { token };
  }

  private async tick(events: LivenessEvents): Promise<void> {
    const podId = this.podId;
    if (!podId || this.ticking) return;
    this.ticking = true;
    try {
      if (this.token) {
        const kept = await this.redis.eval(REFRESH, 1, this.keyOf(podId), this.token, String(this.ttlMs));
        if (kept === 1) {
          this.provenAt = Date.now();
          return;
        }
        this.token = null;
        events.lost();
      }
      events.restored(await this.prove(podId));
    } catch (error) {
      // Unreachable, and long enough that the key has expired: others may reap this pod now.
      if (this.token && Date.now() - this.provenAt > this.ttlMs) {
        this.token = null;
        events.lost();
      }
      this.logger.warn(`liveness refresh failed: ${String(error)}`);
    } finally {
      this.ticking = false;
    }
  }
}

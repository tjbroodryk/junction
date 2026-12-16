import type { Clock } from '../../../kernel/index.js';
import { LuaScript } from '../../../limits/infrastructure/redis/lua-script.js';
import { redisKeys } from '../../../redis-keys.js';
import type { RedisClient } from '../../../redis.module.js';
import type { RunPauseStore } from '../../application/ports.js';
import type { RunPause } from '../../domain/run.js';

/** The tenant's own pause; a group's is `g:` and its key, so no run key can collide with it. */
const TENANT_FIELD = 't';

/** Lifts one pause, and takes the tenant off the paused list with its last: one script, so a pause landing meanwhile keeps it on. */
const RESUME = new LuaScript(`
local lifted = redis.call('HDEL', KEYS[1], ARGV[1])
if redis.call('HLEN', KEYS[1]) == 0 then redis.call('SREM', KEYS[2], ARGV[2]) end
return lifted
`);

/**
 * Pauses in Redis, one hash per tenant and a set of the tenants with any,
 * under one hash tag since a pause writes both at once: what the state
 * store is Redis for keeps them off Postgres. Postgres's
 * queries can't see them, so callers read them here and pass them in.
 */
export class RedisRunPauseStore implements RunPauseStore {
  readonly inSql = false;

  constructor(
    private readonly redis: RedisClient,
    private readonly prefix: string,
    private readonly clock: Clock,
  ) {}

  async pause(tenantId: string, groupKey: string | null, reason: string | null): Promise<RunPause> {
    const key = this.key(tenantId);
    const field = fieldOf(groupKey);
    // Set only if absent, then read back: the first pause's reason and time are what stays.
    const results = await this.redis
      .multi()
      .hsetnx(key, field, JSON.stringify({ reason, pausedAt: this.clock.now().toISOString() }))
      .hget(key, field)
      .sadd(this.tenantsKey(), tenantId)
      .exec();
    const stored = results?.[1]?.[1];
    if (typeof stored !== 'string') throw new Error(`pause of ${tenantId} was not stored`);
    return toPause(tenantId, field, stored);
  }

  async resume(tenantId: string, groupKey: string | null): Promise<boolean> {
    const lifted = await RESUME.run(this.redis, [this.key(tenantId), this.tenantsKey()], [fieldOf(groupKey), tenantId]);
    return Number(lifted) > 0;
  }

  async list(tenantId: string): Promise<RunPause[]> {
    const fields = await this.redis.hgetall(this.key(tenantId));
    return Object.entries(fields).map(([field, value]) => toPause(tenantId, field, value));
  }

  async listAll(): Promise<RunPause[]> {
    const tenants = await this.redis.smembers(this.tenantsKey());
    if (tenants.length === 0) return [];
    const pipeline = this.redis.pipeline();
    for (const tenantId of tenants) pipeline.hgetall(this.key(tenantId));
    const results = (await pipeline.exec()) ?? [];
    return tenants.flatMap((tenantId, index) =>
      Object.entries((results[index]?.[1] ?? {}) as Record<string, string>).map(([field, value]) => toPause(tenantId, field, value)),
    );
  }

  private key(tenantId: string): string {
    return redisKeys(this.prefix).pause.tenant(tenantId);
  }

  private tenantsKey(): string {
    return redisKeys(this.prefix).pause.tenants;
  }
}

function fieldOf(groupKey: string | null): string {
  return groupKey === null ? TENANT_FIELD : `g:${groupKey}`;
}

function toPause(tenantId: string, field: string, value: string): RunPause {
  const { reason, pausedAt } = JSON.parse(value) as { reason: string | null; pausedAt: string };
  return { tenantId, groupKey: field === TENANT_FIELD ? null : field.slice(2), reason, pausedAt: new Date(pausedAt) };
}

/**
 * `JUNCTION_BACKEND`: one setting for what the transport adapters run on,
 * each of which can still be set on its own and then wins.
 *
 * - `postgres` (the default): one pod, everything in Postgres. Today's
 *   defaults, so an install that sets nothing is unchanged.
 * - `redis`: any number of pods on Postgres and Redis (`REDIS_URL`).
 * - `rabbitmq`: any number of pods on Postgres and RabbitMQ (`RABBITMQ_URL`).
 * - `push`: serverless; wakes pushed by `JUNCTION_PUSH_SENDER`, pods
 *   proved alive by their leases alone.
 * - `postgres-pooled`: any number of pods on Postgres alone, through a
 *   transaction-mode pooler (RDS Proxy, PgBouncer). Wakes go from the
 *   outbox to `/v1/internal/wake` (`push`, with `JUNCTION_PUSH_DELIVERY=direct`
 *   and a dispatcher), and nothing holds a session: no startup options, no
 *   named statements, no LISTEN, no session locks. See `docs/rds-proxy.md`.
 *
 * The vault is not in it: where secrets are sealed is a security choice,
 * made on its own (`JUNCTION_VAULT`).
 */
import { type Env, needed, oneOf, onOff, readEnv, trimmed } from './env.js';

export type Backend = 'postgres' | 'redis' | 'rabbitmq' | 'push' | 'postgres-pooled';

const BACKEND_NAMES = ['postgres', 'redis', 'rabbitmq', 'push', 'postgres-pooled'] as const;

export interface BackendSettings {
  JUNCTION_SCHEDULER: string;
  JUNCTION_LIVENESS: string;
  JUNCTION_EVENT_BUS: string;
  JUNCTION_TOOL_TRANSPORT: string;
  JUNCTION_STATE_STORE: string;
  /**
   * `none`: connected straight to Postgres, so a connection is a session and
   * the pool sends its settings at startup and names its statements.
   * `transaction`: through a transaction-mode pooler, so neither; the
   * settings come from the role (`docs/rds-proxy.md`), and the wake store
   * polls instead of listening.
   */
  DATABASE_POOLER: string;
}

export const BACKENDS: Record<Backend, BackendSettings> = {
  postgres: { JUNCTION_SCHEDULER: 'local', JUNCTION_LIVENESS: 'postgres', JUNCTION_EVENT_BUS: 'postgres', JUNCTION_TOOL_TRANSPORT: 'pull', JUNCTION_STATE_STORE: 'postgres', DATABASE_POOLER: 'none' },
  redis: { JUNCTION_SCHEDULER: 'redis', JUNCTION_LIVENESS: 'redis', JUNCTION_EVENT_BUS: 'redis', JUNCTION_TOOL_TRANSPORT: 'redis', JUNCTION_STATE_STORE: 'redis', DATABASE_POOLER: 'none' },
  // Limits, the fair queue and pauses stay in Postgres: RabbitMQ is no place for them, and Redis is not assumed.
  rabbitmq: { JUNCTION_SCHEDULER: 'rabbitmq', JUNCTION_LIVENESS: 'rabbitmq', JUNCTION_EVENT_BUS: 'rabbitmq', JUNCTION_TOOL_TRANSPORT: 'rabbitmq', JUNCTION_STATE_STORE: 'postgres', DATABASE_POOLER: 'none' },
  push: { JUNCTION_SCHEDULER: 'push', JUNCTION_LIVENESS: 'lease', JUNCTION_EVENT_BUS: 'postgres', JUNCTION_TOOL_TRANSPORT: 'pull', JUNCTION_STATE_STORE: 'postgres', DATABASE_POOLER: 'none' },
  // `push` with `JUNCTION_PUSH_DELIVERY=direct` is the many-pods-on-Postgres-alone scheduler (docs/runtimes.md);
  // unlike `push` above, its pods are long-lived, so they prove it with a heartbeat rather than leases alone.
  'postgres-pooled': {
    JUNCTION_SCHEDULER: 'push',
    JUNCTION_LIVENESS: 'heartbeat',
    JUNCTION_EVENT_BUS: 'postgres-poll',
    JUNCTION_TOOL_TRANSPORT: 'pull',
    JUNCTION_STATE_STORE: 'postgres',
    DATABASE_POOLER: 'transaction',
  },
};

/**
 * A transport setting's value, and what the operator set to get it
 * (`JUNCTION_SCHEDULER=redis`, or `JUNCTION_BACKEND=redis`), for errors that
 * name it. Throws on an unknown `JUNCTION_BACKEND`.
 */
export function chosen(env: Env, setting: keyof BackendSettings): { value: string; by: string } {
  const own = trimmed(env, setting);
  if (own) return { value: own, by: `${setting}=${own}` };
  const { JUNCTION_BACKEND: backend } = readEnv({ JUNCTION_BACKEND: oneOf(BACKEND_NAMES, 'postgres') }, env);
  return { value: BACKENDS[backend][setting], by: `JUNCTION_BACKEND=${backend}` };
}

/** A RabbitMQ adapter's connection. */
export interface Connection {
  url: string;
  /** Prefixes every exchange and queue, so two installs can share a server. */
  prefix: string;
}

/** What a Redis adapter takes: the client is one for the process (`REDIS`), so only the prefix is its own. */
export interface RedisSettings {
  /** Prefixes every key and channel, so two installs can share a server. */
  prefix: string;
}

/** `REDIS_PREFIX`, for an adapter resolved to `redis`. */
export function redisFromEnv(env: Env): RedisSettings {
  return { prefix: trimmed(env, 'REDIS_PREFIX') ?? DEFAULT_PREFIX };
}

/** The process's one Redis client, as `redis.module.ts` builds it. */
export interface RedisConnection {
  url: string;
  /** `REDIS_CLUSTER=on`: `url` is one node of a Redis Cluster (ElastiCache with cluster mode, Serverless). */
  cluster: boolean;
}

/** `REDIS_URL` and `REDIS_CLUSTER` when any adapter resolves to `redis`, else null and no client is made. */
export function redisConnectionFromEnv(env: Env): RedisConnection | null {
  const settings = Object.keys(BACKENDS.postgres) as (keyof BackendSettings)[];
  const user = settings.map((setting) => chosen(env, setting)).find((setting) => setting.value === 'redis');
  if (!user) {
    return null;
  }
  const { REDIS_CLUSTER: cluster } = readEnv({ REDIS_CLUSTER: onOff(false) }, env);
  return { url: needed(env, 'REDIS_URL', user.by), cluster };
}

/** `RABBITMQ_URL` and `RABBITMQ_PREFIX`, for the adapter `by` resolved to `rabbitmq`. */
export function rabbitFromEnv(env: Env, by: string): Connection {
  return { url: needed(env, 'RABBITMQ_URL', by), prefix: trimmed(env, 'RABBITMQ_PREFIX') ?? DEFAULT_PREFIX };
}

const DEFAULT_PREFIX = 'junction';

/**
 * Combinations that boot and then misbehave, said at boot instead of found
 * later. The pooler check is a guess from the URL (PgBouncer's port, or a
 * host naming a pooler or an RDS Proxy endpoint), which is all there is to
 * go on before connecting.
 */
export function backendWarnings(env: Env): string[] {
  const resolved = resolvedBackend(env);
  const warnings: string[] = [];
  if (looksPooled(env.DATABASE_URL)) {
    const fix = 'Use JUNCTION_BACKEND=postgres-pooled (docs/rds-proxy.md), or redis or rabbitmq.';
    for (const setting of ['JUNCTION_LIVENESS', 'JUNCTION_EVENT_BUS'] as const) {
      if (resolved[setting] === 'postgres') {
        warnings.push(`${setting}=postgres holds a session of its own, and DATABASE_URL looks like a transaction-mode pooler: through one the session is not this pod's. ${fix}`);
      }
    }
    if (resolved.DATABASE_POOLER === 'none') {
      warnings.push(`DATABASE_POOLER=none sends session settings and names statements, and DATABASE_URL looks like a transaction-mode pooler, which pins or breaks on both. ${fix}`);
    }
  }
  if (resolved.JUNCTION_EVENT_BUS === 'memory' && env.NODE_ENV === 'production') {
    warnings.push('JUNCTION_EVENT_BUS=memory reaches this pod only: other pods hear nothing it publishes.');
  }
  return warnings;
}

function looksPooled(url: string | undefined): boolean {
  if (!url) return false;
  try {
    const { hostname, port } = new URL(url);
    return port === '6432' || /pooler|pgbouncer|\.proxy-[a-z0-9]+\..*rds\.amazonaws\.com$/i.test(hostname);
  } catch {
    return false;
  }
}

/** Every transport setting as it resolves, for the boot log. */
export function resolvedBackend(env: Env): BackendSettings {
  const settings = Object.keys(BACKENDS.postgres) as (keyof BackendSettings)[];
  return Object.fromEntries(settings.map((setting) => [setting, chosen(env, setting).value])) as unknown as BackendSettings;
}

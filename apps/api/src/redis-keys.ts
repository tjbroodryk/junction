/**
 * Every Redis key and channel the API names, in one place:
 * `<prefix>:<area>:<thing>[:<id>]`, `:` between segments and one word to a
 * segment. The prefix is `REDIS_PREFIX` (`junction`).
 *
 * | area | what |
 * |---|---|
 * | `sched` | the scheduler's delayed wakes and its stream per priority |
 * | `bus` | event bus group streams, retries and dead letters; Pub/Sub channels |
 * | `pod` | a pod's liveness key |
 * | `tools` | a tool queue's stream (`@junction/sdk`'s `serveRedis` names it too) |
 * | `pause` | run pauses, a hash per tenant |
 * | `rq` | the fair resource queue (`JUNCTION_STATE_STORE=redis`) |
 * | `rl` | the rate limiter (`JUNCTION_STATE_STORE=redis`) |
 *
 * Every key carries a hash tag, so on a cluster (`REDIS_CLUSTER=on`) an
 * area's keys share a slot and one script, `MULTI`, `MGET` or `XREADGROUP`
 * may touch them together: `{sched}`, `{bus}` (its channels are not keys and
 * stay untagged), `{pod}`, `{tools}`, `{pause}`, and `{state}` for `rq` and
 * `rl` together. The state store's scripts make keys from the prefix as they
 * go, and the limiter reads the queue's `rq:count`, so they name
 * `state.slot` as their one key, which is what routes them on a cluster; the
 * rest are undeclared keys on the same slot. An area is one slot, so a
 * cluster spreads areas across shards, not one area's load.
 */
export function redisKeys(prefix: string) {
  return {
    sched: {
      delayed: `${prefix}:{sched}:delayed`,
      wake: (priority: string) => `${prefix}:{sched}:wake:${priority}`,
    },
    bus: {
      groups: `${prefix}:{bus}:groups`,
      group: (name: string) => `${prefix}:{bus}:group:${name}`,
      /** Failed events waiting out their backoff, by when they are due. */
      backoff: (name: string) => `${prefix}:{bus}:backoff:${name}`,
      /** Due retries, read like the group's own stream. */
      retry: (name: string) => `${prefix}:{bus}:retry:${name}`,
      dead: (name: string) => `${prefix}:{bus}:dead:${name}`,
      /** Pub/Sub, per event type: `event` for durable publishes, `signal` for signals. */
      channel: (kind: 'event' | 'signal', type: string) => `${prefix}:bus:${kind}:${type}`,
      /** Pub/Sub, one per pod, for `signalTo`. */
      podChannel: (podId: string) => `${prefix}:bus:pod:${podId}`,
    },
    pod: (podId: string) => `${prefix}:{pod}:${podId}`,
    tools: (queue: string) => `${prefix}:{tools}:${queue}`,
    pause: {
      tenant: (tenantId: string) => `${prefix}:{pause}:tenant:${tenantId}`,
      /** The tenants with any pause. */
      tenants: `${prefix}:{pause}:tenants`,
    },
    state: {
      /** Never written: the state store's scripts name it as their key so a cluster routes them to `{state}`'s slot. */
      slot: `${prefix}:{state}:slot`,
    },
    /** A fair-queue key; the scripts make the same through `rq_key` in `LUA_KEYS`. */
    rq: (thing: string, id?: string) => (id === undefined ? `${prefix}:{state}:rq:${thing}` : `${prefix}:{state}:rq:${thing}:${id}`),
    /** A limiter key; the scripts make the same through `rl_key` in `LUA_KEYS`. */
    rl: (thing: string, id?: string) => (id === undefined ? `${prefix}:{state}:rl:${thing}` : `${prefix}:{state}:rl:${thing}:${id}`),
  };
}

/** The `rq` and `rl` key makers for the scripts, which take the prefix as `ARGV[1]`. */
export const LUA_KEYS = `
local P = ARGV[1] .. ':{state}'
local function rq_key(thing, id) if id then return P .. ':rq:' .. thing .. ':' .. id end return P .. ':rq:' .. thing end
local function rl_key(thing, id) if id then return P .. ':rl:' .. thing .. ':' .. id end return P .. ':rl:' .. thing end
`;

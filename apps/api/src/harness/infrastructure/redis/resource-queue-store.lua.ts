import { LUA_KEYS } from '../../../redis-keys.js';

/**
 * The fair queue's scripts. Each is one atomic step; times are the callers'
 * (the harness clock, in ms), as the Postgres queue takes them.
 *
 * Keys are `rq:<thing>[:<id>]` under the prefix (`redis-keys.ts`). Per key K:
 * - `rq:key:K`, a hash: virtual time, the drain lease (`leased_by`,
 *   `lease_until`), `drain_requested`, `next_drain_at`, `updated_at`.
 * - `rq:shares:K`, each tenant's finish tag; `w:<tenant>` fields its weight.
 * - `rq:count:K`, how many steps wait on K. The limiter's take reads it, so the
 *   two must share a prefix.
 * - `rq:tenants:K`, waiters per tenant, and per tenant a sorted set
 *   `rq:class:K:<tenant>:<class>` per class of `compareWithinTenant`, two to a
 *   priority from the highest down: `2 * (9 - priority)` started, one more
 *   not yet started. Twenty, and an empty one costs the window nothing. A
 *   started root scores by its first grant, the rest by the root's
 *   creation; the member is `<root created>:<parked>:<id>`, so ties fall the
 *   way the comparator breaks them.
 *
 * Per waiter, `rq:waiter:<interrupt id>`: where it waits and what the order
 * needs. Per root, `rq:grant:<root>` its first grant, and
 * `rq:unstarted:<root>` its waiters still in a not-started class, moved up
 * when the root is first granted.
 *
 * Across keys: `rq:due` (keys by next drain), `rq:waited` (keys with
 * waiters), `rq:keys` (keys by last use, for pruning), `rq:depth` (waiters by
 * owner), and `rq:epoch` / `rq:checked` for the rebuild check.
 */

/** How long a root's first grant is remembered for parks that come after it. */
const GRANT_MEMORY_MS = 30 * 24 * 60 * 60_000;

const PRELUDE = `${LUA_KEYS}
local function q(k) return rq_key('key', k) end
local function shares(k) return rq_key('shares', k) end
local function count(k) return rq_key('count', k) end
local function tenants(k) return rq_key('tenants', k) end
local function zset(k, t, c) return rq_key('class', k .. ':' .. t .. ':' .. c) end
local function waiter(id) return rq_key('waiter', id) end
local function granted(root) return rq_key('grant', root) end
local function unstarted(root) return rq_key('unstarted', root) end
local DUE, WAITED, KEYS, DEPTH = rq_key('due'), rq_key('waited'), rq_key('keys'), rq_key('depth')
local function n(x) return string.format('%.17g', x) end
local function pad(x) return string.format('%015.0f', x) end
local function present(v) return v and v ~= '' end

local function enter(id, k, t, c, score, member, root, owner)
  redis.call('ZADD', zset(k, t, c), score, member)
  redis.call('HINCRBY', tenants(k), t, 1)
  redis.call('INCR', count(k))
  redis.call('SADD', WAITED, k)
  redis.call('HINCRBY', DEPTH, owner, 1)
  if c % 2 == 1 then redis.call('SADD', unstarted(root), id) end
end

local function leave(id, k, t, c, member, root, owner)
  redis.call('ZREM', zset(k, t, c), member)
  if redis.call('HINCRBY', tenants(k), t, -1) <= 0 then redis.call('HDEL', tenants(k), t) end
  if redis.call('DECR', count(k)) <= 0 then
    redis.call('DEL', count(k))
    redis.call('SREM', WAITED, k)
  end
  redis.call('HINCRBY', DEPTH, owner, -1)
  redis.call('SREM', unstarted(root), id)
end

local function record(id)
  local f = redis.call('HMGET', waiter(id), 'key', 'tenant', 'class', 'score', 'member', 'root', 'owner')
  if not f[1] then return nil end
  return { k = f[1], t = f[2], c = tonumber(f[3]), score = f[4], member = f[5], root = f[6], owner = f[7] }
end
`;

/** ARGV: prefix, key, drain_at ms or '', now ms. */
export const ENQUEUE = `${PRELUDE}
local k, drain_at, now = ARGV[2], ARGV[3], tonumber(ARGV[4])
local f = redis.call('HMGET', q(k), 'next_drain_at', 'lease_until')
if drain_at ~= '' and (not present(f[1]) or tonumber(drain_at) < tonumber(f[1])) then
  redis.call('HSET', q(k), 'next_drain_at', drain_at)
  redis.call('ZADD', DUE, drain_at, k)
end
if present(f[2]) and tonumber(f[2]) > now then redis.call('HSET', q(k), 'drain_requested', '1') end
redis.call('HSET', q(k), 'updated_at', n(now))
redis.call('ZADD', KEYS, n(now), k)
return 1
`;

/** Writes only when a drain holds the key and has not been asked yet. ARGV: prefix, key, now ms. */
export const NUDGE = `${PRELUDE}
local k, now = ARGV[2], tonumber(ARGV[3])
local f = redis.call('HMGET', q(k), 'lease_until', 'drain_requested')
if present(f[1]) and tonumber(f[1]) > now and f[2] ~= '1' then redis.call('HSET', q(k), 'drain_requested', '1') end
return 1
`;

/** Nil when another holds the lease, which is asked to go round once more. ARGV: prefix, key, leased_by, now ms, lease_until ms. */
export const ACQUIRE = `${PRELUDE}
local k, leased_by, now, lease_until = ARGV[2], ARGV[3], tonumber(ARGV[4]), ARGV[5]
local f = redis.call('HMGET', q(k), 'leased_by', 'lease_until', 'vt')
if present(f[2]) and tonumber(f[2]) > now and f[1] ~= leased_by then
  redis.call('HSET', q(k), 'drain_requested', '1')
  return nil
end
redis.call('HSET', q(k), 'leased_by', leased_by, 'lease_until', lease_until, 'drain_requested', '0', 'updated_at', n(now))
redis.call('ZADD', KEYS, n(now), k)
return { f[3] or '0', redis.call('HGETALL', shares(k)) }
`;

/** ARGV: prefix, key, leased_by, lease_until ms. */
export const RENEW = `${PRELUDE}
local k, leased_by = ARGV[2], ARGV[3]
if redis.call('HGET', q(k), 'leased_by') ~= leased_by then return 0 end
redis.call('HSET', q(k), 'lease_until', ARGV[4])
return 1
`;

/**
 * Writes the tags back and lets go; a tenant's weight is kept as first
 * written, as the Postgres upsert keeps it. ARGV: prefix, key, leased_by,
 * virtual time, shares JSON `{tenant: [finish, weight]}`, next_drain_at ms or '', now ms.
 */
export const RELEASE = `${PRELUDE}
local k, leased_by, vt, next_drain, now = ARGV[2], ARGV[3], ARGV[4], ARGV[6], ARGV[7]
local f = redis.call('HMGET', q(k), 'leased_by', 'drain_requested')
if f[1] ~= leased_by then return 0 end
redis.call('HSET', q(k), 'vt', vt, 'drain_requested', '0', 'updated_at', now)
redis.call('HDEL', q(k), 'leased_by', 'lease_until')
if next_drain ~= '' then
  redis.call('HSET', q(k), 'next_drain_at', next_drain)
  redis.call('ZADD', DUE, next_drain, k)
else
  redis.call('HDEL', q(k), 'next_drain_at')
  redis.call('ZREM', DUE, k)
end
for t, share in pairs(cjson.decode(ARGV[5])) do
  redis.call('HSET', shares(k), t, n(share[1]))
  redis.call('HSETNX', shares(k), 'w:' .. t, n(share[2]))
end
redis.call('ZADD', KEYS, now, k)
return f[2] == '1' and 2 or 1
`;

/**
 * A step about to park. Its class comes from whether its root has been
 * granted anything, here or as the caller knows. Once only per interrupt.
 * ARGV: prefix, id, key, tenant, root, priority (0-9), root created ms,
 * root first granted ms or '', parked ms, owner, data JSON.
 */
export const ADD = `${PRELUDE}
local id, k, t, root = ARGV[2], ARGV[3], ARGV[4], ARGV[5]
if redis.call('EXISTS', waiter(id)) == 1 then return 0 end
local first = redis.call('GET', granted(root))
if not first and ARGV[8] ~= '' then
  first = ARGV[8]
  redis.call('SET', granted(root), first, 'PX', ${GRANT_MEMORY_MS})
end
local priority = math.max(0, math.min(9, tonumber(ARGV[6]) or 0))
local c = 2 * (9 - priority) + (first and 0 or 1)
local score = first or ARGV[7]
local member = pad(tonumber(ARGV[7])) .. ':' .. pad(tonumber(ARGV[9])) .. ':' .. id
redis.call('HSET', waiter(id), 'key', k, 'tenant', t, 'class', c, 'score', score, 'member', member, 'root', root, 'owner', ARGV[10], 'data', ARGV[11])
enter(id, k, t, c, score, member, root, ARGV[10])
return 1
`;

/** Ids that are not waiters are passed over. ARGV: prefix, ids... */
export const REMOVE = `${PRELUDE}
local removed = 0
for i = 2, #ARGV do
  local r = record(ARGV[i])
  if r then
    leave(ARGV[i], r.k, r.t, r.c, r.member, r.root, r.owner)
    redis.call('DEL', waiter(ARGV[i]))
    removed = removed + 1
  end
end
return removed
`;

/** ARGV: prefix, id, new key, its owner. */
export const MOVE = `${PRELUDE}
local id, to, owner = ARGV[2], ARGV[3], ARGV[4]
local r = record(id)
if not r or r.k == to then return 0 end
leave(id, r.k, r.t, r.c, r.member, r.root, r.owner)
enter(id, to, r.t, r.c, r.score, r.member, r.root, owner)
redis.call('HSET', waiter(id), 'key', to, 'owner', owner)
return 1
`;

/**
 * Each root's first grant, once: its waiters still in a not-started class
 * move up to the started one, scored by the grant. ARGV: prefix, at ms, roots...
 */
export const MARK_GRANTED = `${PRELUDE}
local at = ARGV[2]
for i = 3, #ARGV do
  local root = ARGV[i]
  if redis.call('SET', granted(root), at, 'NX', 'PX', ${GRANT_MEMORY_MS}) then
    for _, id in ipairs(redis.call('SMEMBERS', unstarted(root))) do
      local r = record(id)
      if r and r.c % 2 == 1 then
        redis.call('ZREM', zset(r.k, r.t, r.c), r.member)
        redis.call('ZADD', zset(r.k, r.t, r.c - 1), at, r.member)
        redis.call('HSET', waiter(id), 'class', r.c - 1, 'score', at)
      end
    end
    redis.call('DEL', unstarted(root))
  end
end
return 1
`;

/**
 * The drain's window, as the Postgres query cuts it: each tenant's first
 * `perTenant` in its own order, then every tenant's first before anyone's
 * second, lowest finish tag first (none yet first), to `total`. Flat
 * `[id, data, root first granted or '']` triples.
 * ARGV: prefix, key, perTenant, total.
 */
export const WINDOW = `${PRELUDE}
local k, per, total = ARGV[2], tonumber(ARGV[3]), tonumber(ARGV[4])
local picked = {}
local finish = {}
for _, t in ipairs(redis.call('HKEYS', tenants(k))) do
  local tag = redis.call('HGET', shares(k), t)
  finish[t] = tag and tonumber(tag) or -1
  local rank = 0
  for c = 0, 19 do
    if rank >= per then break end
    for _, m in ipairs(redis.call('ZRANGE', zset(k, t, c), 0, per - rank - 1)) do
      picked[#picked + 1] = { rank = rank, t = t, id = string.match(m, '^[^:]*:[^:]*:(.*)$') }
      rank = rank + 1
    end
  end
end
table.sort(picked, function(a, b)
  if a.rank ~= b.rank then return a.rank < b.rank end
  if finish[a.t] ~= finish[b.t] then return finish[a.t] < finish[b.t] end
  if a.t ~= b.t then return a.t < b.t end
  return a.id < b.id
end)
local out = {}
for i = 1, math.min(total, #picked) do
  local id = picked[i].id
  local f = redis.call('HMGET', waiter(id), 'data', 'root')
  if f[1] then
    out[#out + 1] = id
    out[#out + 1] = f[1]
    out[#out + 1] = redis.call('GET', granted(f[2])) or ''
  end
end
return out
`;

/**
 * Keys whose drain is due and not held, then keys with waiters, no drain
 * booked and no holder, up to `limit`. ARGV: prefix, now ms, limit.
 */
export const DUE_DRAINS = `${PRELUDE}
local now, limit = tonumber(ARGV[2]), tonumber(ARGV[3])
local out, seen = {}, {}
local function free(k)
  local lease = redis.call('HGET', q(k), 'lease_until')
  return not present(lease) or tonumber(lease) <= now
end
for _, k in ipairs(redis.call('ZRANGEBYSCORE', DUE, '-inf', n(now), 'LIMIT', 0, limit)) do
  if #out >= limit then break end
  if free(k) then out[#out + 1] = k; seen[k] = true end
end
for _, k in ipairs(redis.call('SMEMBERS', WAITED)) do
  if #out >= limit then break end
  if not seen[k] and not present(redis.call('HGET', q(k), 'next_drain_at')) and free(k) then out[#out + 1] = k end
end
return out
`;

/**
 * Forgets keys untouched since `idle_before` with no waiter, lease or drain
 * booked, their tags with them. One still in use is moved to the back, so
 * it does not stand in front of idle ones every time. ARGV: prefix,
 * idle_before ms, now ms, limit.
 */
export const PRUNE = `${PRELUDE}
local idle_before, now, limit = ARGV[2], tonumber(ARGV[3]), tonumber(ARGV[4])
local pruned = 0
for _, k in ipairs(redis.call('ZRANGEBYSCORE', KEYS, '-inf', idle_before, 'LIMIT', 0, limit)) do
  local f = redis.call('HMGET', q(k), 'next_drain_at', 'drain_requested', 'lease_until')
  local leased = present(f[3]) and tonumber(f[3]) >= now
  if present(f[1]) or f[2] == '1' or leased or redis.call('EXISTS', count(k)) == 1 then
    redis.call('ZADD', KEYS, n(now), k)
  else
    redis.call('DEL', q(k), shares(k))
    redis.call('ZREM', KEYS, k)
    pruned = pruned + 1
  end
end
return pruned
`;

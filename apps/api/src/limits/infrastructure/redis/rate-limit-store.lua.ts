import { LUA_KEYS } from '../../../redis-keys.js';
import { GO_WITHIN_MS, NOT_SOON_MS } from '../../domain/gcra.js';

/**
 * The limiter's scripts. Each is one atomic step on Redis's own clock
 * (`TIME`), so every pod books a key on one timeline, as `now()` does in
 * Postgres. `limits/domain/gcra.ts` is the arithmetic; these repeat it the
 * way `rate-limit-store.sql.ts` does, and the resource gate contract test holds all
 * three to the same answers.
 *
 * Keys are made inside the scripts from a prefix (`ARGV[1]`), since a take
 * only learns some of them (a reservation's keys) once it runs. That rules
 * out Redis Cluster, which a take could not use anyway: the tenant's key and
 * the platform's would sit on different slots.
 *
 * Per key, a hash `rl:bucket:<key>` of `{tat, in_use}`, and its pace in
 * `rl:pace:<key>`. Per reservation, a hash `rl:reservation:<id>` of what it
 * took, each key's policy as it was taken under, when it may run, its lease,
 * and whether it settled. Unsettled reservations sit in `rl:lease`, a sorted
 * set by lease end, for the sweeper. A settled one expires after
 * `RETENTION_MS`. A take reads the fair queue's `rq:count:<key>` to queue
 * behind steps already parked there (`redis-keys.ts`).
 *
 * Numbers go out as `%.17g` strings: Redis turns a Lua number into an
 * integer reply, and `tostring` keeps only 14 digits of an epoch ms.
 */

/** As long as Postgres keeps a settled reservation before pruning it. */
export const RETENTION_MS = 7 * 24 * 60 * 60_000;

const PRELUDE = `${LUA_KEYS}
local LEASES = rl_key('lease')
local NOT_SOON = ${NOT_SOON_MS}
local function n(x) return string.format('%.17g', x) end
local function now_ms()
  local t = redis.call('TIME')
  return tonumber(t[1]) * 1000 + tonumber(t[2]) / 1000
end
local function bucket_key(k) return rl_key('bucket', k) end
-- The key's pace: pace() in gcra.ts.
local function pace_key(k) return rl_key('pace', k) end
local function pace_of(k) return tonumber(redis.call('GET', pace_key(k)) or '') end
local function res_key(id) return rl_key('reservation', id) end
-- Kept by the fair queue: how many steps are parked on a key.
local function waiting_key(k) return rq_key('count', k) end

local cache = {}
local function state(k)
  local s = cache[k]
  if s then return s end
  local v = redis.call('HMGET', bucket_key(k), 'tat', 'in_use')
  s = { tat = v[1] and tonumber(v[1]) or nil, in_use = v[2] and tonumber(v[2]) or 0, dirty = false }
  cache[k] = s
  return s
end
local function save()
  for k, s in pairs(cache) do
    if s.dirty then
      if s.tat then
        redis.call('HSET', bucket_key(k), 'tat', n(s.tat), 'in_use', n(s.in_use))
      else
        redis.call('HSET', bucket_key(k), 'in_use', n(s.in_use))
      end
    end
  end
end
`;

/**
 * Takes, all keys or none. `mode`:
 * - `one`: a step's own take. A replay first, then nobody queued on
 *   `waitKeys`, then the booking. One verdict.
 * - `together`: one advance's first takes, summed and booked at one time, a
 *   reservation each; `apart` when they cannot all go that way.
 * - `many`: the drain's takes in order, each as it would be alone, stopping
 *   after the first that `stopKey` refuses. A verdict each.
 *
 * A verdict is `{outcome, key, wait_ms, taken, cost, capacity}`, as the SQL's
 * row. Costs come sorted by key, policed ones only; `policies` maps each to
 * `[capacity, emission_ms, returns_on_release, horizon_ms]`.
 *
 * ARGV: prefix, mode, lease_ms, stop_key, waitKeys (JSON), policies (JSON),
 * requests (JSON `[{id, tenant, surface, costs: [[key, cost]]}]`).
 */
export const TAKE = `${PRELUDE}
local mode = ARGV[2]
local lease_ms = tonumber(ARGV[3])
local stop_key = ARGV[4]
local wait_keys = cjson.decode(ARGV[5])
local policies = cjson.decode(ARGV[6])
local requests = cjson.decode(ARGV[7])
local now = now_ms()

local function entries(costs)
  local out = {}
  for _, c in ipairs(costs) do
    local p = policies[c[1]]
    out[#out + 1] = { k = c[1], c = tonumber(c[2]), cap = tonumber(p[1]), t = tonumber(p[2]), ror = p[3] == 1, hz = tonumber(p[4]) }
  end
  return out
end

-- book() in gcra.ts.
local function book(es)
  for _, e in ipairs(es) do
    if e.c > e.cap then return { 'impossible', e.k, 0, e.c, e.cap } end
  end
  for _, e in ipairs(es) do
    if e.ror and state(e.k).in_use + e.c > e.cap then return { 'throttled', e.k, NOT_SOON } end
  end
  local at, latest = now, nil
  for _, e in ipairs(es) do
    if not e.ror then
      local tat = state(e.k).tat or now
      local slot = math.max(tat, now) + e.c * e.t - e.cap * e.t
      if slot > at then at = slot; latest = e.k end
    end
  end
  local shortest, first = nil, nil
  for _, e in ipairs(es) do
    if not e.ror and at - now > e.hz then
      first = first or e.k
      if not shortest or e.hz < shortest then shortest = e.hz end
    end
  end
  if shortest then return { 'throttled', latest or first, at - shortest - now } end
  return { 'granted', at }
end

local function apply(es, at)
  for _, e in ipairs(es) do
    local s = state(e.k)
    if e.ror then s.in_use = s.in_use + e.c else s.tat = math.max(s.tat or at, at) + e.c * e.t end
    s.dirty = true
  end
end

local function taken_of(es)
  local taken = {}
  for _, e in ipairs(es) do taken[e.k] = n(e.c) end
  return taken
end

local function reserve(r, es, at)
  if #es == 0 then return end
  local pol = {}
  for _, e in ipairs(es) do pol[e.k] = { n(e.t), e.ror and 1 or 0, n(e.cap) } end
  local lease_until = now + lease_ms
  redis.call('HSET', res_key(r.id), 'tenant', r.tenant, 'surface', r.surface, 'taken', cjson.encode(taken_of(es)),
    'pol', cjson.encode(pol), 'not_before', n(at), 'taken_at', n(now), 'lease_until', n(lease_until))
  redis.call('ZADD', LEASES, n(lease_until), r.id)
end

local function replay(r)
  local f = redis.call('HMGET', res_key(r.id), 'taken', 'not_before')
  if not f[1] then return nil end
  return { 'replayed', '', n(math.max(0, tonumber(f[2]) - now)), f[1], '', '' }
end

local function verdict(r)
  local es = entries(r.costs)
  local b = book(es)
  if b[1] == 'impossible' then return { 'impossible', b[2], '0', '{}', n(b[4]), n(b[5]) } end
  if b[1] == 'throttled' then return { 'throttled', b[2], n(b[3]), '{}', '', '' } end
  apply(es, b[2])
  reserve(r, es, b[2])
  return { 'granted', '', n(b[2] - now), #es == 0 and '{}' or cjson.encode(taken_of(es)), '', '' }
end

local function queued()
  for _, k in ipairs(wait_keys) do
    if tonumber(redis.call('GET', waiting_key(k)) or '0') > 0 then return k end
  end
  return nil
end

if mode == 'one' then
  local r = requests[1]
  local out = replay(r)
  if not out then
    local q = queued()
    if q then
      out = { 'queued', q, '0', '{}', '', '' }
    elseif #r.costs == 0 then
      out = { 'unpoliced', '', '0', '{}', '', '' }
    else
      out = verdict(r)
    end
  end
  save()
  return { out }
end

if mode == 'together' then
  for _, r in ipairs(requests) do
    if redis.call('EXISTS', res_key(r.id)) == 1 then return { 'apart', '0' } end
  end
  if queued() then return { 'apart', '0' } end
  local sums, order = {}, {}
  for _, r in ipairs(requests) do
    for _, c in ipairs(r.costs) do
      if not sums[c[1]] then order[#order + 1] = c[1]; sums[c[1]] = 0 end
      sums[c[1]] = sums[c[1]] + tonumber(c[2])
    end
  end
  if #order == 0 then return { 'unpoliced', '0' } end
  table.sort(order)
  local summed = {}
  for _, k in ipairs(order) do summed[#summed + 1] = { k, sums[k] } end
  local es = entries(summed)
  local b = book(es)
  if b[1] ~= 'granted' then return { 'apart', '0' } end
  apply(es, b[2])
  for _, r in ipairs(requests) do reserve(r, entries(r.costs), b[2]) end
  save()
  return { 'together', n(b[2] - now) }
end

-- many
local out = {}
for _, r in ipairs(requests) do
  local v = replay(r) or verdict(r)
  out[#out + 1] = v
  if v[1] == 'throttled' and v[2] == stop_key then break end
end
save()
return out
`;

/**
 * `settled` and `charged` in gcra.ts. Once only; a reservation whose lease
 * lapsed gave its take back already, so its late settle charges everything
 * used. Returns the keys it gave capacity back on.
 *
 * ARGV: prefix, reservation id, actual usage (JSON `{key: used}`).
 */
export const SETTLE = `${PRELUDE}
local id = ARGV[2]
local r = res_key(id)
local f = redis.call('HMGET', r, 'taken', 'pol', 'not_before', 'taken_at', 'settled_at', 'lease_lapsed', 'used', 'paced_at')
if not f[1] or f[7] then return {} end
local went_out = f[8] and true or false
local lapsed = f[6] == '1'
if f[5] and not lapsed then return {} end
local now = now_ms()
local taken, pol, actual = cjson.decode(f[1]), cjson.decode(f[2]), cjson.decode(ARGV[3])
local elapsed = math.max(0, now - tonumber(f[3] or f[4]))
local charged, gave = {}, {}
for k, v in pairs(taken) do
  local t, ror = tonumber(pol[k][1]), pol[k][2] == 1
  local reserved = lapsed and 0 or tonumber(v)
  local used = tonumber(actual[k] or 0)
  local owed = 0
  if not ror and used > reserved then owed = math.max(0, used - reserved - elapsed / t) end
  if ror then charged[k] = '0' elseif used <= reserved then charged[k] = n(used) else charged[k] = n(reserved + owed) end
  local s = state(k)
  if ror then
    if reserved > 0 then
      s.in_use = math.max(0, s.in_use - reserved); s.dirty = true
      gave[#gave + 1] = k
    end
  elseif used < reserved then
    if s.tat then s.tat = s.tat - (reserved - used) * t; s.dirty = true end
    gave[#gave + 1] = k
  elseif owed > 0 then
    s.tat = math.max(s.tat or now, now) + owed * t; s.dirty = true
  end
  -- settledPace in gcra.ts, for work that went out.
  if went_out and not ror then
    local paced = pace_of(k)
    if used < reserved then
      if paced then redis.call('SET', pace_key(k), n(paced - (reserved - used) * t)) end
    elseif owed > 0 then
      redis.call('SET', pace_key(k), n(math.max(paced or now, now) + owed * t))
    end
  end
end
redis.call('HSET', r, 'settled_at', f[5] or n(now), 'used', ARGV[3], 'charged', cjson.encode(charged))
redis.call('ZREM', LEASES, id)
redis.call('PEXPIRE', r, ${RETENTION_MS})
save()
return gave
`;

/**
 * `refunded` in gcra.ts: everything taken goes back. `lease_lapsed` marks
 * one the sweeper closed, whose late settle may still come.
 *
 * ARGV: prefix, reservation id, lapsed ("1" or "0").
 */
export const REFUND = `${PRELUDE}
local id = ARGV[2]
local r = res_key(id)
local f = redis.call('HMGET', r, 'taken', 'pol', 'settled_at', 'paced_at')
if not f[1] or f[3] then return 0 end
local taken, pol = cjson.decode(f[1]), cjson.decode(f[2])
for k, v in pairs(taken) do
  local reserved = tonumber(v)
  if reserved > 0 then
    local s = state(k)
    if pol[k][2] == 1 then
      s.in_use = math.max(0, s.in_use - reserved); s.dirty = true
    else
      if s.tat then s.tat = s.tat - reserved * tonumber(pol[k][1]); s.dirty = true end
      -- refundedPace in gcra.ts, for work that went out.
      local paced = f[4] and pace_of(k)
      if paced then redis.call('SET', pace_key(k), n(paced - reserved * tonumber(pol[k][1]))) end
    end
  end
end
redis.call('HSET', r, 'settled_at', n(now_ms()), 'lease_lapsed', ARGV[3])
redis.call('ZREM', LEASES, id)
redis.call('PEXPIRE', r, ${RETENTION_MS})
save()
return 1
`;

/**
 * Whether a reservation's work may go out now, by its rate keys' pace
 * (`pace` in gcra.ts): 0 when it may, and it is then counted as
 * gone; otherwise how long until it could, with nothing taken, so work that
 * goes out late is counted when it goes. Gone, settled or with nothing to
 * space: 0. Several at once, in order, a wait in ms each; a later one in
 * the batch is told a time past the earlier ones' hints. ARGV: prefix,
 * reservation ids...
 */
export const PACE = `${PRELUDE}
local now = now_ms()
-- Within ${GO_WITHIN_MS} ms is now: less than the hop to whoever acts on it.
local GO_WITHIN = ${GO_WITHIN_MS}
-- The pace as this ask goes: keys of those that went are written; those not
-- yet due move only here, so the next in the batch is told a later time.
local clocks = {}
local function clock(k)
  if clocks[k] == nil then clocks[k] = pace_of(k) or false end
  return clocks[k] or nil
end
local function place(id)
  local r = res_key(id)
  local f = redis.call('HMGET', r, 'taken', 'pol', 'settled_at', 'paced_at')
  if not f[1] or f[3] or f[4] then return 0 end
  local taken, pol = cjson.decode(f[1]), cjson.decode(f[2])
  local at, rate = now, {}
  for k, v in pairs(taken) do
    local p = pol[k]
    if p[2] ~= 1 and p[3] then
      local t, cap, c = tonumber(p[1]), tonumber(p[3]), tonumber(v)
      at = math.max(at, math.max(clock(k) or now, now) + c * t - cap * t)
      rate[#rate + 1] = { k = k, t = t, c = c }
    end
  end
  local goes = at - now <= GO_WITHIN
  for _, e in ipairs(rate) do
    clocks[e.k] = math.max(clock(e.k) or at, at) + e.c * e.t
    if goes then redis.call('SET', pace_key(e.k), n(clocks[e.k])) end
  end
  if not goes then return at - now end
  redis.call('HSET', r, 'paced_at', n(now))
  return 0
end
local waits = {}
for i = 2, #ARGV do waits[#waits + 1] = n(place(ARGV[i])) end
return waits
`;

/**
 * Unsettled reservations whose lease has run out, oldest first: `[id,
 * taken]` pairs. One whose hash is gone (lost with a failover) is dropped
 * from the set rather than listed.
 *
 * ARGV: prefix, limit.
 */
export const LAPSED = `${PRELUDE}
local ids = redis.call('ZRANGEBYSCORE', LEASES, '-inf', n(now_ms()), 'LIMIT', 0, tonumber(ARGV[2]))
local out = {}
for _, id in ipairs(ids) do
  local taken = redis.call('HGET', res_key(id), 'taken')
  if taken then
    out[#out + 1] = id
    out[#out + 1] = taken
  else
    redis.call('ZREM', LEASES, id)
  end
end
return out
`;

/** Another full lease from now, for a reservation still unsettled. ARGV: prefix, reservation id, lease_ms. */
export const RENEW = `${PRELUDE}
local id = ARGV[2]
local f = redis.call('HMGET', res_key(id), 'taken', 'settled_at')
if not f[1] or f[2] then return 0 end
local lease_until = n(now_ms() + tonumber(ARGV[3]))
redis.call('HSET', res_key(id), 'lease_until', lease_until)
redis.call('ZADD', LEASES, lease_until, id)
return 1
`;

/** A key's bucket and Redis's clock: `{tat, in_use, now}`, empty strings for a key never taken from. ARGV: prefix, key. */
export const LEVEL = `${PRELUDE}
local v = redis.call('HMGET', bucket_key(ARGV[2]), 'tat', 'in_use')
return { v[1] or '', v[2] or '', n(now_ms()) }
`;

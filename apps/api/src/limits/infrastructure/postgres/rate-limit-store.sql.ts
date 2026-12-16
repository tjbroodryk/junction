import { sql, type SQL } from 'drizzle-orm';
import { DEFAULT_HORIZON_MS, GO_WITHIN_MS, NEVER_REFILLS_UNIT_MS, NOT_SOON_MS, type KeyPolicy } from '../../domain/gcra.js';

/**
 * Which policy governs `key`, as the tail of a `FROM rate_limit_policy rp`:
 * the key's owner's own plus, for a tenant's key, this install's `defaults::…`;
 * most specific wins, measured without the owner; on a tie the
 * tenant's own beats the default. The take, the settle and
 * `GET /v1/policies/resolve` all resolve through this, so they cannot
 * disagree.
 *
 * A tool queue's in-flight key (`queueKey`) is governed only by a policy
 * written for queues: a queue without `maxConcurrency` is unbounded, not
 * held to a catch-all's rate.
 */
export function governingPolicy(key: SQL): SQL {
  return sql`
  WHERE ((rp.owner = split_part(${key}, '::', 1) AND ${key} LIKE rp.match_like)
     OR (rp.owner = 'defaults'
         AND split_part(${key}, '::', 1) <> 'platform'
         AND 'defaults' || substr(${key}, strpos(${key}, '::')) LIKE rp.match_like))
    AND (strpos(${key}, '::tool-queue::') = 0 OR strpos(rp.pattern, '::tool-queue::') > 0)
  ORDER BY rp.specificity - length(rp.owner) DESC, rp.owner = 'defaults', rp.pattern ASC
  LIMIT 1`;
}

/** A key's horizon: its policy's, or its owner kind's default. */
function horizonOf(key: SQL): SQL {
  return sql`COALESCE(rp.horizon_ms, CASE WHEN split_part(${key}, '::', 1) = 'platform' THEN ${DEFAULT_HORIZON_MS.platform}::integer ELSE ${DEFAULT_HORIZON_MS.tenant}::integer END)::numeric`;
}

/** What one unit costs a rate key in ms: `emissionMs` in `limits/domain/gcra.ts`. Null only for a key whose policy has gone. */
const EMISSION = sql`CASE WHEN rp.refill_amount > 0 THEN rp.refill_period_ms / rp.refill_amount WHEN rp.id IS NOT NULL THEN ${NEVER_REFILLS_UNIT_MS}::numeric END`;

/**
 * The first CTE of each statement: with `sync` off, sets `synchronous_commit`
 * off for the statement's own transaction, so its commit, and the release of
 * the row locks it holds until then, does not wait for the flush to disk.
 * Each statement's final SELECT reads from it as its outer side, so it is
 * always evaluated: an unread CTE is not.
 *
 * Null when the session already commits that way: `set_config` pins an RDS
 * Proxy connection, local or not, so it is only sent when it changes something.
 */
function commitMode(sync: CommitOverride): SQL {
  if (sync === null) {
    return sql`commit_mode AS MATERIALIZED (SELECT NULL::text AS setting)`;
  }
  return sql`commit_mode AS MATERIALIZED (SELECT set_config('synchronous_commit', ${sync ? 'on' : 'off'}, true) AS setting)`;
}

/** `synchronous_commit` for a statement's transaction, or null to leave the session's. */
export type CommitOverride = boolean | null;

/** One row of `takeStatement`. Numbers come back as strings. */
export interface TakeRow extends Record<string, unknown> {
  /** `TakeOutcome`'s words, plus the three the store maps at its edge: `replayed`, `unpoliced`, `missing`. */
  outcome: 'replayed' | 'queued' | 'unpoliced' | 'missing' | 'impossible' | 'throttled' | 'granted';
  /** The queued key, the key that could not have it, or the one that was too big. */
  key: string | null;
  /** Granted or replayed: until it may run. Throttled: until it is worth asking again. */
  wait_ms: string | null;
  taken: Record<string, string | number> | null;
  cost: string | null;
  capacity: string | null;
  /** Missing: the keys with no row yet, to be made before asking again. */
  missing: string[] | null;
}

/**
 * A step's take, all keys or none, in one statement: `book` in
 * `limits/domain/gcra.ts`, inline.
 *
 * In order: a reservation already under this id is a replay, and says when
 * its work may run. Otherwise, with someone queued on one of `waitKeys`, the
 * step joins them and nothing is taken. Otherwise the keys' rows are locked
 * (in key order, so two takes cannot deadlock), each key's earliest time is
 * worked out, and the take is booked at the latest of them, unless that is
 * past a key's horizon, a concurrency key is full, or a cost is more than a
 * key's capacity. The rows stay locked only until this statement commits.
 *
 * A key never taken from has no row, and a row cannot be made and locked in
 * one statement: the answer is `missing` and nothing is taken; the caller
 * makes the rows and asks again. Once per key.
 */
export function takeStatement(input: {
  tenantId: string;
  reservationId: string;
  /** `{ "<key>": <cost> }`; the policed ones are what the reservation stores. */
  costsJson: string;
  surface: string;
  leaseMs: number;
  /** Keys whose queue the take must not jump. Empty for the drain's own takes. */
  waitKeys: readonly string[];
  sync: CommitOverride;
}): SQL {
  const waitKeys = input.waitKeys.length > 0 ? sql`ARRAY[${sql.join(input.waitKeys.map((key) => sql`${key}`), sql`, `)}]::text[]` : sql`ARRAY[]::text[]`;
  return sql`
  WITH
  ${commitMode(input.sync)},
  existing AS (
    SELECT r.taken, r.not_before FROM rate_limit_reservation r WHERE r.id = ${input.reservationId}
  ),
  queued AS (
    SELECT k AS resource_key FROM unnest(${waitKeys}) AS k
    WHERE NOT EXISTS (SELECT 1 FROM existing)
      AND EXISTS (SELECT 1 FROM interrupt i WHERE i.payload ->> 'resourceKey' = k AND i.kind = 'resource' AND i.status = 'open')
    LIMIT 1
  ),
  ${bookingCtes(sql`jsonb_each_text(${input.costsJson}::jsonb) AS e`)},
  ins AS (
    INSERT INTO rate_limit_reservation (id, tenant_id, taken, surface, lease_until, not_before)
    SELECT ${input.reservationId}, ${input.tenantId}, (SELECT jsonb_object_agg(k.resource_key, k.cost) FROM k), ${input.surface},
      now() + ${input.leaseMs}::double precision * interval '1 millisecond', to_timestamp(ok.at_ms / 1000)
    FROM ok
    ON CONFLICT (id) DO NOTHING
    RETURNING id
  ),
  ${BUCKET_UPDATE}
  SELECT
    CASE
      WHEN EXISTS (SELECT 1 FROM existing) THEN 'replayed'
      WHEN EXISTS (SELECT 1 FROM queued) THEN 'queued'
      WHEN d.n = 0 THEN 'unpoliced'
      -- Before missing rows: a cost no key could ever fit needs no row to say so.
      WHEN d.too_big IS NOT NULL THEN 'impossible'
      WHEN d.missing IS NOT NULL THEN 'missing'
      WHEN d.full_key IS NOT NULL OR d.beyond IS NOT NULL THEN 'throttled'
      ELSE 'granted'
    END AS outcome,
    COALESCE((SELECT queued.resource_key FROM queued), d.too_big, d.full_key, d.latest) AS key,
    CASE
      WHEN EXISTS (SELECT 1 FROM existing)
        THEN GREATEST(0, COALESCE(extract(epoch FROM (SELECT existing.not_before FROM existing)) * 1000, 0) - d.now_ms)
      WHEN d.full_key IS NOT NULL THEN ${NOT_SOON_MS}::numeric
      WHEN d.beyond IS NOT NULL THEN d.at_ms - d.beyond - d.now_ms
      ELSE d.at_ms - d.now_ms
    END::text AS wait_ms,
    CASE
      WHEN EXISTS (SELECT 1 FROM existing) THEN (SELECT existing.taken FROM existing)
      ELSE COALESCE((SELECT jsonb_object_agg(k.resource_key, k.cost) FROM k), '{}'::jsonb)
    END AS taken,
    (SELECT k.cost FROM k WHERE k.resource_key = d.too_big)::text AS cost,
    (SELECT k.capacity FROM k WHERE k.resource_key = d.too_big)::text AS capacity,
    d.missing
  FROM commit_mode CROSS JOIN d`;
}

/**
 * The middle of a take: `book` from `limits/domain/gcra.ts` over the costs
 * `costs` yields (as `e(key, value)`), against the keys' rows locked in key
 * order. Expects `existing` and `queued` CTEs before it; leaves `k` (each
 * key), `d` (the verdict) and `ok` (one row when it can be booked).
 */
function bookingCtes(costs: SQL): SQL {
  return sql`
  pol AS MATERIALIZED (
    SELECT e.key AS resource_key, e.value::numeric AS cost, rp.capacity, rp.returns_on_release,
      ${horizonOf(sql`e.key`)} AS horizon_ms, ${EMISSION} AS t_ms
    FROM ${costs}
    CROSS JOIN LATERAL (SELECT rp.* FROM rate_limit_policy rp ${governingPolicy(sql`e.key`)}) AS rp
    WHERE NOT EXISTS (SELECT 1 FROM existing) AND NOT EXISTS (SELECT 1 FROM queued)
  ),
  cur AS MATERIALIZED (
    SELECT b.resource_key, b.tat, b.in_use FROM rate_limit_bucket b
    WHERE b.resource_key IN (SELECT resource_key FROM pol)
    ORDER BY b.resource_key
    FOR UPDATE
  ),
  clock AS MATERIALIZED (SELECT extract(epoch FROM now()) * 1000 AS now_ms),
  k AS MATERIALIZED (
    SELECT pol.*, cur.resource_key IS NOT NULL AS present, COALESCE(cur.in_use, 0) AS in_use,
      CASE WHEN NOT pol.returns_on_release AND pol.t_ms IS NOT NULL
        THEN GREATEST(COALESCE(cur.tat, c.now_ms), c.now_ms) + pol.cost * pol.t_ms - pol.capacity * pol.t_ms END AS slot
    FROM pol CROSS JOIN clock c LEFT JOIN cur ON cur.resource_key = pol.resource_key
  ),
  v AS MATERIALIZED (
    SELECT c.now_ms,
      (SELECT count(*) FROM k) AS n,
      (SELECT array_agg(k.resource_key) FROM k WHERE NOT k.present) AS missing,
      (SELECT k.resource_key FROM k WHERE k.cost > k.capacity ORDER BY k.resource_key LIMIT 1) AS too_big,
      (SELECT k.resource_key FROM k
        WHERE (k.returns_on_release AND k.in_use + k.cost > k.capacity) OR (NOT k.returns_on_release AND k.t_ms IS NULL)
        ORDER BY k.resource_key LIMIT 1) AS full_key,
      (SELECT k.resource_key FROM k WHERE k.slot IS NOT NULL ORDER BY k.slot DESC, k.resource_key LIMIT 1) AS latest,
      GREATEST(c.now_ms, COALESCE((SELECT max(k.slot) FROM k), c.now_ms)) AS at_ms
    FROM clock c
  ),
  d AS MATERIALIZED (
    SELECT v.*,
      (SELECT min(k.horizon_ms) FROM k
        WHERE NOT k.returns_on_release AND k.t_ms IS NOT NULL AND v.at_ms - v.now_ms > k.horizon_ms) AS beyond
    FROM v
  ),
  ok AS (
    SELECT d.* FROM d
    WHERE NOT EXISTS (SELECT 1 FROM existing) AND NOT EXISTS (SELECT 1 FROM queued)
      AND d.n > 0 AND d.missing IS NULL AND d.too_big IS NULL AND d.full_key IS NULL AND d.beyond IS NULL
  )`;
}

/** The keys moved on by what `bookingCtes` booked. After an `ins` CTE that writes the reservations. */
const BUCKET_UPDATE = sql`
  upd AS (
    UPDATE rate_limit_bucket b SET
      tat = CASE WHEN k.returns_on_release THEN b.tat ELSE GREATEST(COALESCE(b.tat, ok.at_ms), ok.at_ms) + k.cost * k.t_ms END,
      in_use = CASE WHEN k.returns_on_release THEN b.in_use + k.cost ELSE b.in_use END,
      updated_at = now()
    FROM k, ok
    -- Gated on a reservation written, so a take racing a replay of the same id books once.
    WHERE b.resource_key = k.resource_key AND EXISTS (SELECT 1 FROM ins)
    RETURNING b.resource_key
  )`;

/** One row of `takeTogetherStatement`. */
export interface TakeTogetherRow extends Record<string, unknown> {
  outcome: 'together' | 'unpoliced' | 'missing' | 'apart';
  wait_ms: string | null;
  missing: string[] | null;
}

/**
 * Several steps' takes, from one advance, booked as one: the costs summed
 * per key, one time for all of them, but a reservation each, so each settles,
 * refunds and replays as its own take would. Like `takeStatement` otherwise,
 * in one statement.
 *
 * `apart` when they cannot all go together this way: one has a reservation
 * already (a replay), someone is queued on one of `waitKeys`, the sum is more
 * than a key's capacity or past its horizon, or a concurrency key is full.
 * Nothing is taken then, and each takes on its own.
 */
export function takeTogetherStatement(input: {
  tenantId: string;
  /** `[{ id, surface, costs: { "<key>": <cost> } }]`, a reservation id each. */
  requestsJson: string;
  leaseMs: number;
  waitKeys: readonly string[];
  sync: CommitOverride;
}): SQL {
  const waitKeys = input.waitKeys.length > 0 ? sql`ARRAY[${sql.join(input.waitKeys.map((key) => sql`${key}`), sql`, `)}]::text[]` : sql`ARRAY[]::text[]`;
  return sql`
  WITH
  ${commitMode(input.sync)},
  reqs AS MATERIALIZED (
    SELECT q.value ->> 'id' AS id, q.value ->> 'surface' AS surface, q.value -> 'costs' AS costs
    FROM jsonb_array_elements(${input.requestsJson}::jsonb) AS q
  ),
  existing AS (
    SELECT 1 FROM rate_limit_reservation r WHERE r.id IN (SELECT id FROM reqs) LIMIT 1
  ),
  queued AS (
    SELECT k AS resource_key FROM unnest(${waitKeys}) AS k
    WHERE NOT EXISTS (SELECT 1 FROM existing)
      AND EXISTS (SELECT 1 FROM interrupt i WHERE i.payload ->> 'resourceKey' = k AND i.kind = 'resource' AND i.status = 'open')
    LIMIT 1
  ),
  summed AS (
    SELECT c.key, sum(c.value::numeric)::text AS value FROM reqs, jsonb_each_text(reqs.costs) AS c GROUP BY c.key
  ),
  ${bookingCtes(sql`summed AS e`)},
  ins AS (
    INSERT INTO rate_limit_reservation (id, tenant_id, taken, surface, lease_until, not_before)
    SELECT reqs.id, ${input.tenantId}, own.taken, reqs.surface,
      now() + ${input.leaseMs}::double precision * interval '1 millisecond', to_timestamp(ok.at_ms / 1000)
    FROM ok, reqs
    CROSS JOIN LATERAL (
      SELECT jsonb_object_agg(c.key, c.value::numeric) AS taken FROM jsonb_each_text(reqs.costs) AS c
      WHERE c.key IN (SELECT resource_key FROM k)
    ) AS own
    WHERE own.taken IS NOT NULL
    ON CONFLICT (id) DO NOTHING
    RETURNING id
  ),
  ${BUCKET_UPDATE}
  SELECT
    CASE
      WHEN EXISTS (SELECT 1 FROM existing) OR EXISTS (SELECT 1 FROM queued) THEN 'apart'
      WHEN d.n = 0 THEN 'unpoliced'
      WHEN d.too_big IS NOT NULL THEN 'apart'
      WHEN d.missing IS NOT NULL THEN 'missing'
      WHEN d.full_key IS NOT NULL OR d.beyond IS NOT NULL THEN 'apart'
      ELSE 'together'
    END AS outcome,
    (d.at_ms - d.now_ms)::text AS wait_ms,
    d.missing
  FROM commit_mode CROSS JOIN d`;
}

/**
 * Makes the rows a take found missing, and the keys' pace rows with
 * them: a step goes out only after its take, so `paceStatement` can lock
 * its rows without making them. A key's first take only.
 */
export function makeBucketsStatement(keys: readonly string[]): SQL {
  const array = sql`ARRAY[${sql.join(keys.map((key) => sql`${key}`), sql`, `)}]::text[]`;
  return sql`
WITH made AS (
  INSERT INTO rate_limit_bucket (resource_key) SELECT unnest(${array})
  ON CONFLICT (resource_key) DO NOTHING
)
INSERT INTO rate_limit_pace (resource_key) SELECT unnest(${array})
ON CONFLICT (resource_key) DO NOTHING`;
}

/**
 * Whether a reservation's work may go out now, by the keys' pace
 * (`pace` in `limits/domain/gcra.ts`): 0 when it may, and it is counted
 * as gone; otherwise how long until it could, with nothing taken, so work
 * that goes late is counted when it goes. A reservation with nothing
 * policed, settled, or gone, may go now. The pace rows are locked in key
 * order, as a take locks its buckets.
 */
export function paceStatement(reservationId: string, sync: CommitOverride): SQL {
  return sql`
  WITH
  ${commitMode(sync)},
  r AS MATERIALIZED (
    SELECT id, taken, paced_at FROM rate_limit_reservation WHERE id = ${reservationId} AND settled_at IS NULL FOR UPDATE
  ),
  clock AS MATERIALIZED (SELECT extract(epoch FROM now()) * 1000 AS now_ms),
  k AS MATERIALIZED (
    SELECT t.key AS resource_key, t.value::numeric AS cost, rp.capacity, ${EMISSION} AS t_ms
    FROM r, jsonb_each_text(r.taken) AS t
    CROSS JOIN LATERAL (SELECT rp.* FROM rate_limit_policy rp ${governingPolicy(sql`t.key`)}) AS rp
    WHERE r.paced_at IS NULL AND NOT rp.returns_on_release
  ),
  cur AS MATERIALIZED (
    SELECT o.resource_key, o.tat FROM rate_limit_pace o
    WHERE o.resource_key IN (SELECT resource_key FROM k)
    ORDER BY o.resource_key
    FOR UPDATE
  ),
  s AS MATERIALIZED (
    SELECT x.at_ms, x.now_ms, x.at_ms - x.now_ms <= ${GO_WITHIN_MS} AS goes
    FROM (
      SELECT GREATEST(c.now_ms, COALESCE(
        (SELECT max(GREATEST(COALESCE(cur.tat, c.now_ms), c.now_ms) + k.cost * k.t_ms - k.capacity * k.t_ms)
         FROM k LEFT JOIN cur ON cur.resource_key = k.resource_key),
        c.now_ms)) AS at_ms, c.now_ms
      FROM clock c
    ) x
  ),
  -- Only work going now takes its place; asked early, nothing is held.
  upd AS (
    UPDATE rate_limit_pace o SET tat = GREATEST(COALESCE(o.tat, s.at_ms), s.at_ms) + k.cost * k.t_ms
    FROM k, s WHERE o.resource_key = k.resource_key AND s.goes
    RETURNING o.resource_key
  ),
  mark AS (
    UPDATE rate_limit_reservation res SET paced_at = now()
    FROM r, s WHERE res.id = r.id AND r.paced_at IS NULL AND s.goes
    RETURNING res.id
  )
  SELECT (CASE WHEN EXISTS (SELECT 1 FROM r WHERE r.paced_at IS NOT NULL) OR s.goes THEN 0 ELSE s.at_ms - s.now_ms END)::text AS wait_ms
  FROM commit_mode CROSS JOIN s`;
}

/** Each key's governing policy, for the drain's batch; a key with none is left out. */
export function policiesStatement(keys: readonly string[]): SQL {
  return sql`
SELECT k AS resource_key, rp.id, rp.capacity, rp.refill_amount, rp.refill_period_ms, rp.returns_on_release, ${horizonOf(sql`k`)} AS horizon_ms
FROM unnest(ARRAY[${sql.join(keys.map((key) => sql`${key}`), sql`, `)}]::text[]) AS k
CROSS JOIN LATERAL (SELECT rp.* FROM rate_limit_policy rp ${governingPolicy(sql`k`)}) AS rp`;
}

/** One row of `policiesStatement`. Numbers come back as strings. */
export interface PolicyRow extends Record<string, unknown> {
  resource_key: string;
  id: string;
  capacity: string;
  refill_amount: string;
  refill_period_ms: number;
  returns_on_release: boolean;
  horizon_ms: string;
}

export function policyOf(row: PolicyRow): KeyPolicy {
  return {
    capacity: Number(row.capacity),
    refillAmount: Number(row.refill_amount),
    refillPeriodMs: Number(row.refill_period_ms),
    returnsOnRelease: row.returns_on_release,
    horizonMs: Number(row.horizon_ms),
  };
}

/**
 * Reconciles a reservation against what was used, as `settled` in
 * `limits/domain/gcra.ts`: under-use gives the difference back, over-use is
 * charged now, a concurrency key gives the slot back. Never refuses; once
 * only. Says which keys gave capacity back, the only ones with a queue
 * worth draining.
 *
 * A reservation whose lease lapsed gave its take back already, so its late
 * settle charges everything used.
 */
export function settleStatement(reservationId: string, actualJson: string, sync: CommitOverride): SQL {
  return sql`
  WITH
  ${commitMode(sync)},
  clock AS MATERIALIZED (SELECT extract(epoch FROM now()) * 1000 AS now_ms),
  -- Each key's reserved, used and owed, as owed() and charged() in gcra.ts:
  -- the overage less what the key refilled since the work could start.
  e AS MATERIALIZED (
    SELECT x.key AS resource_key, x.reserved, x.used, x.returns_on_release, x.t_ms, x.went_out,
      CASE WHEN x.returns_on_release OR x.t_ms IS NULL OR x.used <= x.reserved THEN 0
           ELSE GREATEST(0, x.used - x.reserved - x.elapsed_ms / x.t_ms) END AS owed
    FROM (
      SELECT t.key, r.paced_at IS NOT NULL AS went_out,
        CASE WHEN r.lease_lapsed THEN 0 ELSE t.value::numeric END AS reserved,
        COALESCE((${actualJson}::jsonb ->> t.key)::numeric, 0) AS used,
        COALESCE(rp.returns_on_release, false) AS returns_on_release,
        ${EMISSION} AS t_ms,
        GREATEST(0, k.now_ms - extract(epoch FROM COALESCE(r.not_before, r.taken_at)) * 1000) AS elapsed_ms
      FROM rate_limit_reservation r CROSS JOIN clock k, jsonb_each_text(r.taken) AS t
      LEFT JOIN LATERAL (SELECT rp.* FROM rate_limit_policy rp ${governingPolicy(sql`t.key`)}) AS rp ON true
      WHERE r.id = ${reservationId} AND r.used IS NULL AND (r.settled_at IS NULL OR r.lease_lapsed)
    ) AS x
  ),
  closed AS (
    UPDATE rate_limit_reservation r
    SET settled_at = COALESCE(r.settled_at, now()), used = ${actualJson}::jsonb,
      charged = (
        SELECT COALESCE(jsonb_object_agg(e.resource_key,
          CASE WHEN e.returns_on_release THEN 0 WHEN e.used <= e.reserved THEN e.used ELSE e.reserved + e.owed END), '{}'::jsonb)
        FROM e
      )
    WHERE r.id = ${reservationId} AND r.used IS NULL AND (r.settled_at IS NULL OR r.lease_lapsed)
    RETURNING r.id
  ),
  -- Gated on the close, so a second settle that lost the race moves nothing.
  moved AS (
    UPDATE rate_limit_bucket b SET
      tat = CASE
        WHEN e.returns_on_release OR e.t_ms IS NULL THEN b.tat
        WHEN e.used < e.reserved THEN b.tat - (e.reserved - e.used) * e.t_ms
        ELSE GREATEST(COALESCE(b.tat, k.now_ms), k.now_ms) + e.owed * e.t_ms
      END,
      in_use = CASE WHEN e.returns_on_release THEN GREATEST(0, b.in_use - e.reserved) ELSE b.in_use END,
      updated_at = now()
    FROM e, clock k
    WHERE b.resource_key = e.resource_key AND EXISTS (SELECT 1 FROM closed)
      AND ((e.returns_on_release AND e.reserved > 0) OR (NOT e.returns_on_release AND e.t_ms IS NOT NULL AND (e.used < e.reserved OR e.owed > 0)))
    RETURNING b.resource_key, (e.returns_on_release OR e.used < e.reserved) AS gave_back
  ),
  -- The pace moved the same way, for work that went out: settledPace in gcra.ts.
  pace_moved AS (
    UPDATE rate_limit_pace o SET
      tat = CASE WHEN e.used < e.reserved THEN o.tat - (e.reserved - e.used) * e.t_ms
                 ELSE GREATEST(COALESCE(o.tat, k.now_ms), k.now_ms) + e.owed * e.t_ms END
    FROM e, clock k
    WHERE o.resource_key = e.resource_key AND EXISTS (SELECT 1 FROM closed) AND e.went_out
      AND NOT e.returns_on_release AND e.t_ms IS NOT NULL AND (e.used < e.reserved OR e.owed > 0)
    RETURNING o.resource_key
  )
  SELECT moved.resource_key FROM commit_mode LEFT JOIN moved ON moved.gave_back`;
}

/**
 * Gives a whole reservation back, for work that never happened: a denied tool
 * call, a cancelled step, a lease the sweeper closed (`lapsed`). As
 * `refunded` in `limits/domain/gcra.ts`.
 *
 * Its own statement rather than a settle with an empty actual: "refund
 * everything" is a different intention from "here is what it used", and a call
 * site passing `{}` reads like an oversight.
 */
export function refundStatement(reservationId: string, lapsed: boolean, sync: CommitOverride): SQL {
  return sql`
  WITH
  ${commitMode(sync)},
  res AS (
    UPDATE rate_limit_reservation r SET settled_at = now(), lease_lapsed = ${lapsed}
    WHERE r.id = ${reservationId} AND r.settled_at IS NULL
    RETURNING r.taken, r.paced_at IS NOT NULL AS went_out
  ),
  e AS MATERIALIZED (
    SELECT x.key AS resource_key, x.value::numeric AS reserved, res.went_out,
      COALESCE(rp.returns_on_release, false) AS returns_on_release, ${EMISSION} AS t_ms
    FROM res, jsonb_each_text(res.taken) AS x
    LEFT JOIN LATERAL (SELECT rp.* FROM rate_limit_policy rp ${governingPolicy(sql`x.key`)}) AS rp ON true
  ),
  moved AS (
    UPDATE rate_limit_bucket b SET
      tat = CASE WHEN NOT e.returns_on_release AND e.t_ms IS NOT NULL THEN b.tat - e.reserved * e.t_ms ELSE b.tat END,
      in_use = CASE WHEN e.returns_on_release THEN GREATEST(0, b.in_use - e.reserved) ELSE b.in_use END,
      updated_at = now()
    FROM e
    WHERE b.resource_key = e.resource_key AND e.reserved > 0
    RETURNING b.resource_key
  ),
  -- refundedPace in gcra.ts, for work that went out.
  pace_moved AS (
    UPDATE rate_limit_pace o SET tat = o.tat - e.reserved * e.t_ms
    FROM e
    WHERE o.resource_key = e.resource_key AND e.went_out AND NOT e.returns_on_release AND e.t_ms IS NOT NULL AND e.reserved > 0
    RETURNING o.resource_key
  )
  SELECT (SELECT count(*) FROM moved) AS moved FROM commit_mode`;
}

/** The drain's batch: lock its keys' rows, in key order, and read them with the database's clock. */
export function lockBucketsStatement(keys: readonly string[]): SQL {
  return sql`
SELECT b.resource_key, b.tat::text AS tat, b.in_use::text AS in_use, (extract(epoch FROM now()) * 1000)::text AS now_ms
FROM rate_limit_bucket b
WHERE b.resource_key = ANY(ARRAY[${sql.join(keys.map((key) => sql`${key}`), sql`, `)}]::text[])
ORDER BY b.resource_key
FOR UPDATE`;
}

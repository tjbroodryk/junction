# Throughput metering and resource allocation

What the ATC did, what junction had, and how junction meters now. Everything
below is built except spend limits (section 5) and a notify-driven drain;
`docs/metering-tests.md` is how it is tested.

## What the ATC does

Read from `features/atc/allocator`, `models/atc/allocator.entity.ts` and
`runtime/allocation-manager.ts`.

- **Resource keys** are strings in a fixed grammar:
  `llm::<provider>::<model>::api-call`, `llm::…::input-tokens`,
  `toolcall::<toolAlias>`. A frame declares what it will need as a
  `ResourceMap` (key → amount) before it runs.
- **Requests, not takes.** `AllocationManager.requestAllocation` writes an
  `atc_resource_requests` row (`callback_id`, `interactive`, `depth`,
  `priority`) with one `atc_request_resources` row per key, records a `queued`
  frame event, and parks on an awakeable.
- **An allocator loop** (`allocator.ts`, `allocator-query.ts`) runs on a
  timer: for every org with pending requests it reads the org's
  `plan_rate_limits` (per key: capacity per minute / hour / day / week, or a
  semaphore), counts what has been allocated in each window from the request
  and usage tables, picks requests in priority order, marks them
  `allocated_at` and resolves the awakeable with the granted map. What it
  cannot grant waits for the next tick.
- **Priority** is `priorityBase + requestCount` within a run, plus
  `interactive` and `depth` on the request. The base was supplied by the
  dispatcher so a step fifty turns into a workflow outranked a fresh one.
- **Usage** is recorded on completion into `atc_resource_usage` per key,
  with `metered_at` / `metered_credits` filled in by a billing job, and rolled
  up into `atc_usage_rollups`. Completion also returns a semaphore slot.
- **Spend limits** are rows in the same limit table against credit-denominated
  keys; the allocator refuses when the org's balance or its per-agent / per-chat
  cap would be exceeded.
- **GC** drops allocated requests after a day and never-allocated ones after
  thirty, so an org that tops up weeks later can still resume.
- What went wrong with it, from the brief: the awakeable could outlive the
  request row (GC, starvation behind a semaphore) and the invocation then slept
  forever with nothing to notice; the resume path had to be journal-shaped;
  and limits lived only in the ATC's database, so a calling service could not
  declare its own.

## What junction had before this

The starting point, as it stood before the sections below were built. The
limiter is GCRA now (section 4), the gate is bound to it, and `resources`
are enforced.

- `limits/`: a token-bucket **rate limiter** over a policy table with
  wildcard patterns, most-specific-wins resolution, all-or-nothing takes
  across several keys, a **reservation** with a lease and a sweeper that
  refunds what was never settled, and `settle` that never refuses (a bucket
  may go negative; the tokens are spent). Deadlock-free across overlapping key
  sets. Integration-tested against Postgres.
- `usage_record`: per-step tokens and cost in micros, priced at write time.
- The `run` row carried `priority` (0–9, set at start, inherited by
  children), `depth`, `turns_completed`, `created_at`: the priority
  dimensions, already indexed for the sweeper.
- The harness had a `resource` interrupt kind, a `ResourceGate` port with a
  no-op binding, and `frame.retry_wait` with a due time — the park and the
  wake already existed for other reasons.
- Tool definitions carried `resources`, not yet enforced; models carry `inputCostPerMTok` /
  `outputCostPerMTok`.

## Resource keys are global

A key's first `::` segment is its owner (`ownerOf` in `resource-key.ts`),
and policies and buckets are keyed by the full key with no tenant column:

- `<tenant id>::…` is that tenant's own capacity:
  `acme::llm::anthropic::claude-sonnet-5-5::input-tokens`, and keys a
  caller declares, which `callerKey` places under the caller's tenant
  (`acme::user:u_42`). A tenant id is the caller's label, which has no `:`
  and is never one of the words that lead keys (`platform`, `defaults`,
  `llm`, `tool`, `tool-queue`).
- `platform::…` is capacity tenants share, such as the limits of the
  platform's own credentials. Every tenant charging it draws on one bucket.

A policy's owner is literal: a tenant id, `platform`, or `defaults` for
this install's defaults for every tenant. The generated `owner` column
holds it, and the `rate_limit_policy_owned` CHECK holds `tenant_id` to it
(null for `platform` and `defaults`). `take` finds a key's candidate
policies by equality on `owner`, so the lookup stays inside one owner,
plus, for a tenant's key, the defaults (`defaults::github:api` governs
every `<tenant>::github:api`, each on its own bucket). No key is ever owned
by `defaults`. The most specific pattern wins, measured without the owner;
on a tie the tenant's own beats the default. `governingPolicy` in
`rate-limit-store.sql.ts` is that rule, and the take, the settle and
`GET /v1/policies/resolve` all use it. Policies are written by the
deployment config or by `PUT /v1/policies` under the tenant's header. An
org is a tenant.
The key grammar in the sections below predates this and omits the owner prefix.

## Claims and usage

Built. An executor may implement `claims(step, { run, frame })`, returning
`ResourceClaim`s of `{ key, meter, estimate }`, and report `usage` by meter
on its `StepOutcome`. `Harness.executeStep` asks the `ResourceGate` between
`openFrame` and `execute`:

- `granted`, with a `notBefore`: the step was booked a time. At or before
  now, it runs; within 250 ms it waits in the pod; further off, the frame
  goes to `resource_wait` with `next_attempt_at` at that time and the run is
  woken then. Then it runs, and `settle`s with the reported usage (a meter
  left out settles at its estimate). A thrown error refunds, unless the
  executor attached usage with `withUsage`.
- `wait`: its time would be past a key's horizon, or a concurrency key is
  full. The step parks on that key's queue (a `resource` interrupt, no due
  time) and the frame goes to `resource_wait`. That status resumes without a
  new attempt, so the reservation id `rsv_<frame>_<attempt>` is the same when
  the drain books it. See "The drain" below.
- `impossible`: the frame fails with `limit_impossible`.

Model calls claim `api-call`, `input-tokens` (prompt characters / 3.5),
`output-tokens` (the ceiling) and report-only cache meters, on the tenant's
keys and also on `platform::` keys when the platform's key pays. The
provider's usage settles them.

A zero estimate is report-only: `take` books it without spending, so it
waits while the key is in debt. `settle` gives under-use back in full and
charges overage less what the key's policy refilled since the work could
start (`not_before`), recording `used` and `charged` on the reservation.
A settle after the lease lapsed charges with the same decay
rather than being dropped. A take, settle or refund is one statement that
locks its keys' rows until it commits.

## How it works

A costed step asks the gate once per attempt and is booked a time to run,
at once or later. Only a time past a key's horizon parks it, on that key's
queue; a drain per key books the queue in fair order on the waiters' behalf
before waking them. The reservation is keyed by the frame attempt, so a step
never pays twice.

### 1. Who claims what

| step | keys | estimate, settled against |
| --- | --- | --- |
| `agent.llm`, `agent.extract`, `agent.compact` (a `summarize` that has something to cut) | `<owner>::llm::<provider>::<model>::api-call`, `…::input-tokens`, `…::output-tokens`, cache meters | 1; prompt chars / 3.5; the output ceiling; 0. Settled at the provider's usage |
| `tool.dispatch`, `workflow.tool` | per called tool: `<tenant>::tool::<name>::invocation`; `<tenant>::tool-queue::<queue>::in-flight` when it goes to a queue; its declared `resources`, under the tenant (`callerKey`) | 1; 1; the spec's `estimate`, default 1. Held until the call closes; settled at the result's `usage` |
| `workflow.llm` | nothing of its own: the child agent run it starts claims for its model calls | |
| any workflow node | its `policy.resources`, else the workflow's `defaults.resources` | joins the node step's claims; held for a `workflow.llm` child's life |
| `run.admit` (frame key `run:admit`) | a workflow's or an agent's own `resources` | taken before the first step, released when the run ends |

Several calls in one dispatch share one reservation, all or nothing. Every
declared key is checked as a caller key when a run starts or a collection is
put, so a bad one is a 422 up front rather than a failure halfway through.

### 2. Admission

`ResourceAdmission.admit` stands between `openFrame` and `execute`:

- A step whose keys already have someone parked on them parks too, without
  asking. Otherwise it would take a time the drain was about to give a step
  that has waited, and fairness would only hold for steps unlucky enough to
  have been turned away once. A retry is a new attempt, so it queues like
  anything else. On Postgres the look and the take are one statement
  (`takeStatement` in `rate-limit-store.sql.ts`): it names the key someone waits
  on and takes nothing, or books as a plain take would.
- Otherwise it asks. `granted` stamps the root's `first_granted_at` and runs
  at its time (see above), `impossible` fails the frame, and `wait` parks on
  the key the gate named.
- Parking writes the queue row and tells the queue of the waiter first, then
  opens the interrupt (`resource:<frame key>#<attempt>`, payload
  `{ resourceKey, frameKey, attempt, claims }`) under the id it gave, then `resource_wait`, and
  books a drain for when the head of the queue comes within the horizon (at
  most a minute out).
- If admission cannot reach the limiter or its queue at all, the step waits
  in `resource_wait` for 2s on the same attempt and asks again, however long
  that takes: an outage stalls steps, it does not fail them.
- A step coming back, woken at its time or resolved by the drain, asks
  again; the limiter replays the booking and says its time has come.
- Its time come, it asks once more when it may go out (`paceAt`). The
  bookings keep to the policy exactly, but steps go out when they are woken,
  and wakes run late by however busy the pods are: steps late together would
  go out together, a burst at the provider the bookings never made. Each
  rate key keeps its pace, a second clock of what has gone out (`pace` in
  `gcra.ts`, `rate_limit_pace`), and a step goes at its booked time or later
  if that clock says more has gone out lately than the policy allows. An
  on-time step is never held. Settles and refunds move it as they move the
  booking, so a key charged by estimate is not held to its estimates.
- A step whose work goes to a worker on a tool queue skips that last ask:
  its call is paced where it is handed out, since waiting for a wake to go
  out would only bunch up again under load. A lease hands a worker only the
  calls its keys' pace lets go now, in the lease's order (priority,
  then oldest), and waits for the
  soonest of the rest; a tool sender that pushes to workers
  (`JUNCTION_TOOL_TRANSPORT` of rabbitmq, redis or lambda) sends a call only
  when its time has come. A call takes its place in the pace only as it goes: asked
  early it is told when it could, and nothing is held, so calls that wait
  past their time (every worker busy) are counted when they go, not when
  they were first asked about, and a backlog leaves at the rate. A worker runs what it is given at once, and its result says
  when it started (`startedAt`), which is where the limit is checked.

### 3. The drain

`ResourceDrain.drain(key)` runs on a `drain` target of the scheduler port,
delivered like a wake by whichever adapter is bound. It is triggered at the
booked time, at once whenever capacity comes back (a settle under estimate,
a refund, a released slot), and by the sweeper for any key whose booked
drain is due, whose drain's pod died holding it, or which has waiters and nothing booked.
A settle reports the keys it gave capacity back on, and only those are
looked at for waiters: a rate key settled at its estimate gave nothing back,
and its next capacity comes with the refill its booked drain is waiting for.

One drain holds a key at a time through a lease on `resource_queue`
(`leased_by`: the pod, and which of its drains); a second is turned away and sets `drain_requested`, so the holder goes round
once more. A pass loads the key's waiters and repeats:

1. Pick the tenant with the lowest start tag `S = max(V, F_tenant)`, and its
   best waiter: highest run priority first, then roots already granted (earliest
   `first_granted_at`), then roots not started (oldest).
2. Book every key the waiter claims, with the waiter's reservation id.
3. Booked: `F = S + cost / weight`, `V = S`, resolve the interrupt with the
   reservation id and its time, wake the run.
4. Past this key's horizon: stop, book the next drain for when it comes
   within it. Skipping to a smaller request would starve large ones.
5. Turned away by another of its keys, such as the tenant's own limit: move
   the waiter to that key's queue and skip the tenant for the rest of the
   pass.

The bookings go 200 to a transaction (`RateLimiter.takeMany`). The pass picks
the next 200 by running the fair order ahead on a copy of the tags as if each
one were booked. The transaction locks every key any of them claims, books
each in that order with `book` from `limits/domain/gcra.ts`, since each time
depends on the ones before it, and writes the reservations and keys once. It
stops after the first this key cannot have within its horizon. The real tags
then move by what was actually booked. Within a batch, a tenant turned away
by another key still has its later waiters in that batch tried. Resolutions go
out 100 at a time while the next batch is booked.

A pass grants at most 1,000 before it writes its tags back. It renews its
lease once half of it has gone. If the key has gone to another drain by
then, the pass stops where it is and writes nothing back. Whatever both
drains granted is one reservation id, taken once.

`cost` is the claim's estimate on this key, so a tenant sending large prompts
on a token key gets equal tokens rather than equal requests. Tags and weights
live in `resource_share`; a tenant with no row has weight 1. A grant taken
with nobody queued doesn't move a tag, which is right: nobody was owed it.

Cancelling a run refunds a grant the drain made that the run never used.

### 4. Windows and concurrency keys

A rate key is GCRA (`limits/domain/gcra.ts`): the same limit as a token
bucket of `capacity` refilled by `refillAmount` every `refillPeriodMs`, at
most `capacity + rate × w` in any window `w`, but kept as one time per key,
`tat`. A unit costs `T = refillPeriodMs / refillAmount` of it and the burst
is `capacity × T`. A take of `c` sets `tat := max(tat, now) + c·T` and may
run at `tat − capacity·T`, so it is never refused for capacity: it is booked
a time. Several keys book at the latest of their times. "600 per hour" is
`capacity 600, refill 600 per 3 600 000 ms`.

Bookings go no further ahead than the key's horizon (`horizonMs` on the
policy; by default 30 s on a tenant's key and 2 s on a `platform::` key).
Past it, the step queues and the drain books it in fair order, so first come
first served only reaches as far as the horizon. A take is one statement
built in TypeScript (`rate-limit-store.sql.ts`), no stored functions: it locks
the keys' rows in key order, works out the time inline, and writes the
reservation, holding the rows until it commits.

A concurrency key is a policy with `returns_on_release` and refill 0: a settle gives the whole take back whatever was used.
"Three of these at once" is capacity 3. On a tool, the slot is held by the
call's interrupt until its result arrives, so a caller running the tool is
what occupies it.

### 5. Spend (not built)

Cost is a meter like any other, not a key family of its own. A priced step
claims `cost-micros` on `<tenant>::cost`, estimated at the ceiling (prompt
estimate and maximum output, times the model's price) and settled at what
`usage_record` prices the call at. A spend limit is a policy on that key:
"$50 a day" is capacity 50 000 000 refilled daily. The cost has a key of its
own, beside the per-model keys, because a policy caps one key, and a
tenant-wide spend limit needs one key every model charges.

Calls paid with junction's credentials could charge `platform::cost` too,
for a cap on what the platform spends overall. A tenant's own credential
never touches it, the same rule as the `platform::llm::…` keys.

A step that would overspend parks before the call rather than failing
after it, and resumes when the limit refills.

### Weights

Every tenant has weight 1 on every key. The drain reads weights from
`resource_share`, so a tenant could be given more, but nothing sets them
and the API has no way to. That is deliberate, until there is a reason.

### 6. Holding a reservation past the step

A tool's claims stand for the call, not for the dispatch step that hands it
out, so the step returns `held` and the harness leaves the reservation
open. Each interrupt the call opens carries `reservationId` and its share
of the claims: the `tool_call`, or the `sub_run` its child runs under. A
call behind an approval is not in the step's reservation at all: it is
opened with its claims and no reservation, and once approved a
`tool.approved` step of its own books them, as a retried call's step does.
Whichever path closes one (a result, a denial, a child
finishing, a deadline, the run ending) tells the `ResourceLedger`, and when
the last holder of a reservation is closed it settles: a tool call pays
what its result reported in `usage`, else its estimate; a child pays its
estimate; anything denied, cancelled or expired pays nothing.

A result's `usage` is keyed by what the tool declared, `{ "github:api": 3 }`.
An undeclared key is refused with a 422.

### Leases

A reservation has a lease (`JUNCTION_RESERVATION_LEASE_MS`, ten minutes). Each sweep
lists the unsettled ones past it. One still held, by an open interrupt
carrying it or by the `run:admit` frame of a run still going, gets another
lease, because a caller may take hours over a tool. The rest belonged to a
pod that died between taking and settling: they are refunded, their keys
drained, and `junction_rate_limit_reservations_lapsed_total` counts them. A
settle that turns up afterwards is still charged, as overage with decay.

### Retrying a tool call

A caller can resolve a call with `error` and a `retry` policy: `strategy`
(`exponential`, `linear`, `fixed`), `initialDelayMs`, `multiplier`,
`maxDelayMs`, `maxAttempts`, `maxDurationMs`, and `retryAfterMs` to override
one wait with what an upstream told it. Unset fields take the harness
defaults, the same `RetryPolicy` a workflow node's retries use. The call
stays open with `awaitingRetry`, `retryAt`, `attempt` and `lastError` on its
payload, and an `interrupt.retrying` event goes out. The attempt's share of
the reservation settles at what it reported, so a concurrency slot comes
back at once.

When the backoff is up the harness runs a `tool.retry` step keyed by
the call and attempt, with the tool's claims. It goes through admission like
a new call, so it queues behind whoever is waiting on the tool's keys. Once
granted, the call is handed out again and announced as `interrupt.opened`.
The model or the workflow sees nothing until an attempt succeeds, or until
attempts run out and the last error is reported as usual.

A provider 429 on a model call is a retry of that one step at the
provider's `Retry-After`, with its reservation refunded. It doesn't drain
or debit the key for anyone else; the next attempt queues through admission
like any other.

### 7. What is measured

All labelled by the key's owner kind, `tenant` or `platform`; the key and the
tenant go on the `resource.drain` span.

- `junction_resource_waits_total{owner, reason}`: steps that did not run at
  once: `booked` a time ahead and woken then, `spaced` (its time come, held
  by its keys' pace), `throttled` (past the horizon, or a concurrency key
  full) or `queued` behind others.
- `junction_resource_wait_duration_seconds{owner, outcome}`: park to resolve.
- `junction_resource_waiters{owner}`: queue depth, set by each sweep.
- `junction_resource_drain_duration_seconds{owner, outcome}`.
- `junction_rate_limit_take_batch_duration_seconds{outcome}`: one
  transaction of the drain's bookings.
- `junction_rate_limit_pace_duration_seconds{outcome}`: placing granted
  reservations on their keys' pace as their work goes out.

### 8. On Redis

`JUNCTION_STATE_STORE=redis` (with `REDIS_URL`) moves the buckets, the
reservations, the fair queue and the run pauses to Redis together; policies, runs, frames
and interrupts stay in Postgres. Each operation is one Lua script on Redis's
clock (`limits/infrastructure/redis/rate-limit-store.lua.ts`,
`harness/infrastructure/redis/resource-queue-store.lua.ts`), and the same contract
tests run the Postgres, Redis and memory stores.

- **Policies** are matched by Postgres as the SQL take matches them, and
  held per pod (`PolicyCache`). Whoever writes a policy calls
  `PolicyCache.changed`, which signals `limits.policies_changed` with the
  owner as its `key` once the write commits, as `TenantDirectory.changed` does
  for tenants; 30s (`POLICY_CACHE_TTL_MS`) bounds a missed signal. A
  reservation keeps the policy it was taken under for its settle.
- **Waiters** are indexed in Redis, per key and tenant in the order the
  drain takes them, with a count per key the take reads, so "is anyone
  queued" and the take are one script. The interrupts stay the truth: each
  window the drain reads is checked against them by id, which also brings
  the frame and the cancel. An entry whose interrupt has closed leaves the
  index; one whose interrupt has not opened yet is passed over for 30s, the
  time a park has to commit, and dropped after.
- **When Redis loses data.** Up to a second of writes can go in a failover
  (AOF, `everysec`). A rate key then briefly admits a little more than its
  limit, and a concurrency key forgets slots until they are released.
  Waiters are put back: each sweep compares Redis's `run_id` and
  `master_replid` with the ones the index was kept on, and on a change (or
  an empty Redis) puts back every open waiter the index lacks. Every five
  minutes it checks regardless.
- **The server.** A primary with a replica, or a cluster
  (`REDIS_CLUSTER=on`). A take touches the tenant's key and the
  platform's, so every bucket, reservation and queue key carries the one
  hash tag `{state}`: on a cluster they share a slot, and so a shard,
  which is as far as the state store scales. `maxmemory-policy
  noeviction`, since an evicted key is a loss nothing would notice.

## Still open

- Spend limits: the `cost-micros` claim and its settle, above.
- A drain triggered by `pg_notify` on bucket writes, if the booked-time
  drain shows up as latency.
- A model call that fails mid-stream refunds instead of settling the tokens
  it streamed, and reasoning tokens are not counted apart from output.
- An optional cap on roots in progress per tenant per key.

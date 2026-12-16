# Plan: shard run state across Postgres primaries

Status: not started. Options weighed, groundwork scoped; no option chosen.
Delete this file in the commit that finishes it.

## Why

Every run, frame, interrupt and tool dispatch is a row in one Postgres
primary, and that primary is the ceiling. The two-million-run test on the
in-cluster stack holds at about 1,180
`add_random` calls a second against a 2,000 floor, with Postgres at 16 of 16
cores from the first build to the latest. API pods, RabbitMQ and Redis have
room. Resolving a tool call (`postgres-harness-store.ts`, `closeOpenOnce`) is
38–47% of database time; leasing, releasing and the frame writes are most of
the rest. About ten row writes a tool call.

Converted to Temporal's unit, that is roughly 5,000–8,000 state transitions a
second: level with or ahead of self-hosted Temporal on one Postgres
(1,000–4,500 by third-party figures). Temporal goes past that by sharding
history over Cassandra; Restate (~90k actions/s on three nodes) by keeping a
general-purpose database out of the hot path. Junction can do neither on one
primary. Sharding keeps Postgres, SQL and transactions, and rows as the truth
(`docs/harness.md`), and adds primaries.

It also bounds what one bad tenant or one long vacuum can do: a shard's
`frame` table is a fraction of the whole.

## Why not yet

One primary has headroom that costs less than sharding:

- Fewer writes per call. The list so far: write a tool step's frame once,
  batch resolutions and run releases across runs (`JUNCTION_RESOLVE_BATCHES` is
  the start), skip the second planning load, move tool hand-out state (the
  `handout_*` columns on `interrupt`) off Postgres. Ten writes a call down to four or five would pass the floor on
  the same 16 cores.
- A bigger primary. 16 cores to 64 is a config change; Postgres scales with
  cores until WAL insertion and lock contention cap it (`LWLock/WALInsert`,
  `IPC/XactGroupUpdate` show in the waits already).

Shard when both are spent, or when an install needs more than the biggest
instance its cloud sells. The groundwork below is worth doing earlier: it is
the same for every option and gets harder as the schema grows.

## The shard key

A run tree: a root and every run under it (children, agent runs, sub-agents)
shares `root_run_id`, and nearly every transaction touches one tree. A child
finishing resolves its parent's interrupt; a resolution wakes its run; a
pipeline's emitted workflows are children of its root. Keyed by root, those
stay on one shard and keep working as single statements, `closeOpenOnce`
included.

Not one shard per root: roots hash into a fixed number of logical shards
(4,096, say), and logical shards map onto a few primaries. Adding primaries
moves logical shards; no run is rehashed. Temporal's `numHistoryShards` is
the same idea.

**The tag is in the ids.** Ids are `prefix_` and 24 random hex characters
(`kernel/identifier.ts:38`). A root takes a random shard; everything under it
(child runs, frames, interrupts, tool calls) is minted with the root's
shard in its first three hex characters. Any id then names its shard:

- a worker resolving `int_7a3…` needs no lookup to reach the right primary;
- `acquireRunLease(runId)`, `finishFrame(frameId)`, `resolveInterrupts(ids)` and the
  rest of the port keep their signatures;
- the distribution column is a `shard smallint` on each table, derived from
  the id, rather than `root_run_id` threaded through every call.

## Options

| | Plain primaries, routed by us | Citus | Aurora Limitless | Cassandra |
|---|---|---|---|---|
| What | N ordinary Postgres; the store picks a pool by shard | Postgres extension: coordinator + workers, tables distributed by a column | AWS's managed sharded Postgres: routers + shards | A store rewritten as Temporal's |
| Managed on | anything: Cloud SQL, RDS, Aurora, Azure, in-cluster | Azure Cosmos DB for PostgreSQL; self-hosted elsewhere. Not on Cloud SQL, AlloyDB, RDS or Aurora | AWS only | Astra, Keyspaces, Scylla; or self-hosted |
| Single-shard statements | unchanged | unchanged, routed when the filter names the shard | unchanged within its SQL subset | rewritten as conditional batches on one partition |
| Cross-shard reads (sweeper, lists, group counts) | written by us: one query a primary, merged | run as-is, in parallel over workers | run as-is | need a separate read store |
| Cross-shard writes | not allowed; must not be needed | allowed, slower, some restricted (`FOR SHARE`, data-modifying CTEs) | allowed with restrictions | not available |
| Adding capacity | move logical shards between primaries (ours to build: copy, cut over) | `citus_add_node`, `citus_rebalance_start()` | AWS scales the shard group | add nodes |
| Runs where Junction runs | yes | only where Citus is | AWS | needs a cluster |
| Cost to build | most code of the SQL options | least code | least code, most lock-in | months |

**Plain primaries** keeps Junction portable (`docs/runtimes.md`: Kubernetes,
Cloud Run, Lambda, each with whatever managed Postgres is next to it) and
uses the managed database every cloud already sells. The cost is the code
Citus would have been: routing, fan-out queries for the sweeper and lists,
moving a logical shard, and migrations run against every primary.

**Citus** is the least code: the coordinator looks like one Postgres, so the
sweeper and lists run unchanged and a missed shard filter is slow rather
than wrong. The cost is where it runs. Production is on Cloud SQL, which
does not offer it, so production would move to self-hosted Citus on GKE (a
database cluster to operate: backups, failover, upgrades, rebalancing) or to
Azure. An install on AWS has no managed Citus.

**Aurora Limitless** is Citus's model under AWS's names (sharded,
collocated, reference and standard tables; routers for the coordinator),
managed. The cost is lock-in to Aurora, a capacity floor that makes it an
expensive place to start, and a SQL subset not yet checked against
`closeOpenOnce`, `FOR SHARE` or `SKIP LOCKED`.

**Cassandra** is ruled out. Cassandra is atomic and isolated within one
partition, has no locks or joins, and reads cheaply only by key. Junction
would need Temporal's machinery to live with that: shard ownership fenced by
range ids, per-shard transfer and timer queues carrying every cross-run
change, a search store for lists. That is months, makes every commit four
round trips, and gives up rows as the truth.

**Recommendation:** the groundwork now; then plain primaries if Junction is
to keep running on any cloud's Postgres, Citus if one self-hosted or Azure
deployment is acceptable. Limitless only for an AWS-only deployment, after
checking its SQL restrictions.

## Groundwork (every option)

1. **Shard in the ids.** `newIdValue` takes an optional shard; the run
   service mints a root's id with a random one and everything under the
   root with the root's (`run.service.ts` child creation, frame and
   interrupt creation in the harness store). A `shardOf(id)`
   helper in `kernel/identifier.ts`. Old ids without a tag map to shard 0.
2. **A `shard smallint` column** on `run`, `frame`, `frame_event`,
   `interrupt`, `run_watcher` and `scheduled_wake`, filled
   from the id, in every primary key and unique index:
   `run_tenant_idempotency`, `frame_run_key`, `frame_run_seq`,
   `interrupt_run_key`. Foreign keys between these tables gain it too.
3. **Idempotency keys leave `run`.** `(tenant_id, idempotency_key)` cannot
   include the shard: the key arrives before the run exists. A small
   `run_idempotency` table keyed by tenant and key, holding the run id (and
   so its shard), written in the start's transaction. Unsharded, or sharded
   by tenant.
4. **Every hot statement names its shard.** `WHERE shard = $n AND id = …` in
   the run lease's acquire, release and renew, `loadRunForPlanning`, the frame writes,
   `closeOpenOnce` (its `resolved`, `held`, `due` and `dropped` CTEs) and the
   tool call hand-out. Under Citus this is what routes to one worker;
   for plain primaries it is a no-op check that the routing was right.
5. **Name the cross-shard operations** and keep the list closed:
   - the sweeper: `expiredRunningFrames`, `framesRunningOn`,
     `releaseRunsHeldBy`, `dueInterrupts`, `runsNeedingWake`,
     `staleOpenGroups`, `acquireSweepLease` (one lease a primary, or a shard
     range);
   - groups and scopes: `countGroupRuns`, `groupHasActiveRoots`,
     `requestCancelIn`, `markDueIn`, `listRunsByKey`, pauses;
   - lists: `listRuns`, `listRunsForConversation`;
   - `findRunByIdempotencyKey`, which step 3 makes a single lookup.

   Nothing else may read or write across trees. A test in the memory world
   that tags every store call with the shards it touched catches a new one.
6. **Tables that stay whole**: `tenant`, `run_definition` (by hash, read by
   every shard), deployment config, the vault, policies, collections, the LLM
   cache, usage ledgers, conversations and transcripts. Under Citus,
   `tenant` and `run_definition` become reference tables and the rest stay on
   the coordinator; for plain primaries they live on primary 0.

## Plan A: plain primaries

1. `DATABASE_URLS` (or `DATABASE_SHARDS=url,url,…`) and a shard map: logical
   shard → primary, kept in the deployment config and read at boot.
2. `PostgresHarnessStore` and `PostgresToolHandOutStore` take a pool per primary
   and pick by `shardOf(id)`; the cross-shard methods from step 5 run on
   every pool and merge.
3. The sweeper runs once a primary, each with its own `sweep_lease` row.
4. Migrations run against every primary (`boot` migrate entrypoint loops).
5. Moving a logical shard: copy its rows to the new primary, mark it moving
   (writes for it wait or retry), copy the tail, flip the map. A tool, not a
   background process, first time round.
6. Load test: the two-million run on 1, 2 and 4 in-cluster primaries of 8
   cores each, against today's one of 16.

## Plan B: Citus

1. A single-node Citus (`citusdata/citus`) in the load-test cluster in place
   of `base/postgres.yaml`; distribute the tables by `shard`, colocated:
   ```sql
   CREATE EXTENSION citus;
   SELECT create_distributed_table('run', 'shard');
   SELECT create_distributed_table('frame', 'shard', colocate_with => 'run');
   -- frame_event, interrupt, run_watcher, scheduled_wake likewise
   SELECT create_reference_table('tenant');
   SELECT create_reference_table('run_definition');
   ```
   In a hand-written migration; Drizzle knows nothing of it.
2. Run the integration suite and the load test unchanged. `EXPLAIN` on each
   hot statement says whether it went to one shard; what fails or fans out
   is the to-do list. Expected: the groundwork's steps 2–4, which are needed
   first. About a day to learn how big that list is.
3. Integration tests against the Citus image, so a statement that stops
   being single-shard fails in CI.
4. Add workers (`citus_add_node`, `citus_rebalance_start()`); the same
   1/2/4-node comparison as plan A.
5. Production: decide self-hosted Citus on GKE or Azure. Cloud SQL cannot
   host it.

## Open questions

- Logical shard count: 4,096 leaves room to grow to hundreds of primaries;
  Citus's own shard count (`citus.shard_count`) is separate and smaller.
- Hot tenants: one tenant's million-run group is spread by root, but its
  group summary and cancel fan out to every primary. Fine at today's call
  rate; watch it.
- `listRunsForConversation`: a conversation's runs are separate roots. Shard
  conversations' runs by conversation instead, or accept the fan-out.
- Event bus, RabbitMQ and Redis are unaffected; the per-primary Postgres
  event bus adapter (if used) needs one listener a primary.

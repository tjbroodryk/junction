# The database

Without an engine underneath, what is left is a state machine: runs,
frames and interrupts, each moving through a few states under concurrency
from many pods. Postgres holds that well. Row locks serialize a run's advance,
unique indexes make a retried step idempotent, one transaction records an
interrupt's resolution and that its run is owed an advance, so a wake lost
on the way is repaired from the row, and every read a pod needs to resume
a run is an indexed lookup on its rows.

It is not free. Rolling your own on Postgres means the schema is the
design: which rows lock in which order, which statements a step costs, how
many indexes an insert pays for, what grows forever and how it is aged
out. Most of this project's history is finding where that goes wrong under
load and fixing it; `git log` and the two lists below are the record.

The database is the hot path. Every tool call is about ten row writes and
most of an advance:

```
frame      opened → finished
interrupt  opened → handed out → answered
run        leased → released
```

At the load test's throughput the primary's cores are the limit and
nothing else is close.

## What a naive version runs into

The obvious design writes a row per step and reads them back when needed.
It falls over in a specific order, and each of these happened here before
it was fixed:

- **Lock bookkeeping, not data.** Every statement locks every index of
  every table it names, and a backend keeps only its first sixteen locks to
  itself; the rest go through a shared lock table the whole primary
  contends on. With 300 connections doing small statements against tables
  with eight to ten indexes each, the database's cores went on
  `LWLock/LockManager`, not on rows.
- **Planning.** Postgres replans an unprepared statement every time, and
  planning locks every index to choose between them. With planning,
  statement times doubled and throughput halved.
- **The WAL flush.** A durable commit waits for its WAL record to reach
  disk. Thousands of tiny commits a second made `WALWrite` and `WALSync`
  the largest wait on every write.
- **Statements per step.** A wake, a lease, a claim, a frame open, a tool
  call insert, a release: each a round trip and a statement, and each tool
  result resolved alone.
- **Fan-out.** Every pod parsed every run event, so adding pods made it
  slower; at sixteen pods the API's CPU and the broker were the limit, at
  136 calls a second.
- **Growth.** Nothing deletes a finished run. Four tables grow forever,
  vacuum grows with them, and a background job deleting old rows one tree
  at a time costs the primary more than the rows it frees. The first cold
  storage design froze 10 trees a second while 190 finished.
- **Deadlocks.** Two batches touching overlapping interrupts and runs in
  arbitrary order deadlock; retrying them alone throws away the batching.

## What is done about it

- **Generic plans always.** Every statement goes as a named prepared
  statement with `plan_cache_mode=force_generic_plan`, so a cached plan
  locks only the indexes it uses and a read of a run, its frames and its
  interrupts stays under the sixteen fast-path locks. Id lists go as one
  array (`= ANY($1)`) so a batch of any size is one statement and one plan.
- **Fewer indexes.** Indexes with no query were dropped and overlapping
  ones merged, so each insert writes fewer and each statement locks fewer.
- **`synchronous_commit` off.** A commit returns before the WAL flush. A
  crash can lose the last fraction of a second of acknowledged writes,
  whole and never half-applied, and the sweeper repairs runs from their
  rows, which it has to do anyway. The flush waits went to zero.
- **Group commits.** Every resolution outside a transaction, a tool
  result, a child finishing, a timer, a cancel, joins a batch on its pod:
  up to twenty a statement, waiting a few milliseconds for company only
  when the pod is busy. Interrupt rows lock first, then run rows, each in
  id order, so overlapping batches queue instead of deadlocking. Run
  releases batch the same way, and the drain writes its grants as one
  statement of its own.
- **Fewer statements.** Side-by-side steps' frames and tool calls go as one
  statement each and ask for capacity as one; wakes and drains asked for
  inside a transaction go once it commits; a queued call's dispatch lives on
  its interrupt rather than a row of its own; a pushed call is written
  already handed out.
- **Definitions stored once.** A run row carried its definition, most of
  its bytes; it now carries a hash of a `run_definition` row written once.
  Starting a run writes the run and nothing else, and a repeated
  idempotency key is caught by the insert's unique index rather than a
  lookup.
- **Nothing hot reads what it doesn't need.** Pauses live in Redis when the
  limits store does, and no run reads them on the hot path; a run's events
  go only to the pods following it; runs under way are advanced ahead of
  new ones so the working set stays small.
- **Built to partition.** Ids lead with their millisecond, frame and
  interrupt ids carry their run, every unique key includes the run, and
  every hot statement names it, so the hot tables range-partition by
  period and a finished period detaches in one statement ("Tuning" in `docs/operating.md`).
- **Measured.** Query time, connection hold time, pool wait, event-loop
  lag, group-commit slots and batch sizes are all metrics, and the load test
  samples `pg_stat_activity` waits so the next limit is found by reading,
  not guessing.

## Why it needs its own database

Run Junction on a database of its own. It is the opposite of an
application's database on every axis:

| | an application's database | Junction's |
| --- | --- | --- |
| **the load** | reads, driven by users clicking | writes: thousands of small ones per run, from many pods at once, under row locks taken in a known order; driven by how many runs are going, not how many users are online |
| **the rows** | the product, updated in place | a journal: a finished run is never updated again and is read rarely |
| **growth** | bounded by the product | unbounded; aged out by detaching a partition, not by `DELETE` |
| **the settings** | defaults | durable commits off, forced generic plans, few indexes, autovacuum at a low percent of dead rows, a lock budget that caps attached partitions |

Sharing a primary means the harness's lock traffic and vacuum pressure
land on the app's queries, and the app's long transactions and ad-hoc
indexes land on the harness's lock budget. Neither can tune the other's
settings, and a deploy that partitions one or turns off durable commits
for it changes the other. Give junction a database of its own, size it for
write throughput and CPU rather than storage, and treat the four hot
tables as the thing being operated.

## Performance

For a self-hosted harness on one Postgres primary, Junction is fast. The
in-cluster load test runs two million
workflow runs, each an `echo`, a `map` over five rate-limited `add_random`
tool calls and a `sum`, against a 16-core Postgres with RabbitMQ and
Redis, and holds:

| | measured |
| --- | --- |
| tool calls resolved | ~1,650 a second (1,180 `add_random` plus `echo` and `sum`) |
| runs completed | ~235 a second, none failing |
| the limit | Postgres at 16 of 16 cores; every other part with headroom |

The natural comparison is self-hosted Temporal, which also keeps its state
in a SQL database and whose unit of throughput is the **state transition**.
The two units are not the same thing, so the table says what each counts
before the numbers are set beside each other.

| | Temporal | Junction |
| --- | --- | --- |
| what one is | "a unit of progress made by a Workflow Execution", recorded in the persistence store: a write of the workflow's mutable state | a row changing state: a frame opened or finished, an interrupt opened or resolved, a run leased or released |
| per unit of work | Temporal's docs: a workflow with two sequential activities is 11 state transitions, two to start, four per activity, one to complete | a tool call is about ten row writes and 0.7 advances: frame open and finish, interrupt open and resolve, hand-out, run lease and release |
| what moves it | a worker replays the workflow code to decide the next step, so every activity costs a workflow task scheduled, started and completed | no replay: the orchestrator plans the next step from the rows inside the advance, so there is no workflow task between steps |

Counted Temporal's way, the test's run is 7 activities at four each plus
three for the workflow, 31 state transitions, and 235 runs a second is
about **7,000 state transitions a second** (the earlier, slightly slower
builds come out between 6,000 and 7,000). The same
test with everything on Redis and no broker holds ~200 runs a second,
about 6,000.

Self-hosted Temporal on one SQL database, from published figures:

| setup | state transitions a second |
| --- | --- |
| Temporal's own scaling walkthrough, MySQL on 4 cores: 4 shards and defaults | 150 |
| the same, tuned to 512 shards, more History memory and pollers | 1,350 |
| an independent test on Postgres with 2 cores: one replica of each service, 512 shards | ~1,000 |
| the same, grown to 12 History replicas, 2,048 shards, 250 pollers and a tuned Postgres cache | ~4,500 |

So at the number, Junction on one primary sits at or above the top of
what has been published for Temporal on one. Two caveats:

- **The conversion is an estimate.** Temporal spends transitions on
  workflow tasks that Junction does not have, and the test workflows
  differ.
- **The machines differ the other way.** Temporal reached its figures on
  a database of two to four cores; Junction's needs sixteen. That is a
  design choice: Temporal's History service caches each workflow's
  mutable state in memory on the shard that owns it and writes history in
  batches, while Junction holds nothing between steps. The price of a run
  that any pod can resume from its rows alone is paid in database CPU.

Temporal Cloud, and a self-hosted Temporal with history sharded over
Cassandra, go well past any single-database number by spreading state over
many nodes. Junction's path past one primary is sharding runs across
primaries (`docs/plans/sharding.md`, a plan).

Sources: Temporal's definition and the per-activity count are from
[docs.temporal.io/workflow-execution](https://docs.temporal.io/workflow-execution);
the walkthrough figures from
[Scaling Temporal: the basics](https://temporal.io/blog/scaling-temporal-the-basics);
the Postgres figures from
[Temporal performance tests](https://piotrmucha.blog/2025/09/12/temporal-performance-tests/),
an independent write-up.


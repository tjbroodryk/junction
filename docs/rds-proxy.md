# Junction behind RDS Proxy

## What pins, according to AWS

Read on 2026-10-30 from [Avoiding pinning an RDS Proxy](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/rds-proxy-pinning.html).
The list changes between proxy releases; read it again before relying on
this page. For every engine:

> Any statement with a text size greater than 16 KB causes the proxy to pin the session.

For PostgreSQL, the conditions that touch what Junction does:

> - Using `SET` commands.
> - Using `PREPARE`, `DISCARD`, `DEALLOCATE`, or `EXECUTE` commands to manage prepared statements.
> - Creating temporary sequences, tables, or views.
> - Declaring cursors.
> - Listening on a notification channel.
> - Manipulating sequences using functions such as `nextval` and `setval`.
> - Interacting with locks using functions such as `pg_advisory_lock` and `pg_try_advisory_lock`.
>   **Note** RDS Proxy does not pin on transaction level advisory locks, specifically `pg_advisory_xact_lock`, `pg_advisory_xact_lock_shared`, `pg_try_advisory_xact_lock`, and `pg_try_advisory_xact_lock_shared`.
> - Setting a parameter, or resetting a parameter to its default. Specifically, using `SET` and `set_config` commands to assign default values to session variables.

and, on setting variables to avoid it:

> However, for PostgreSQL setting a variable leads to session pinning.

What the page does not say, and so is unknown until a real proxy is
checked (the last section):

- Protocol-level prepared statements (a named Parse in the extended query
  protocol, which is what `pg` sends for a named query). Only the SQL
  commands `PREPARE`/`EXECUTE` are listed.
- `SET LOCAL` and `set_config(…, true)`. MySQL's list says `SET LOCAL`
  does not pin; PostgreSQL's makes no such exception, so take it as pinning.
- `options` in the startup packet (`-c name=value`).
- A sequence advanced by a column default (`bigserial`), where the
  statement text never says `nextval`.
- `pg_notify` from a pooled connection. Listening is listed; notifying is
  not. Junction no longer notifies behind the proxy either way.
- Whether "text size" counts bound parameters. Junction's statements are
  under 16 KB of text, but a message or a prompt bound to one is often
  more. If the proxy counts them, every such write pins.

## What Junction did that pins, and what it does instead

`JUNCTION_BACKEND=postgres-pooled` (`DATABASE_POOLER=transaction`, `heartbeat`
liveness, the `postgres-poll` bus, the `push` scheduler) does none of the
first column.

| Where | What it did | Condition | Behind the proxy |
|---|---|---|---|
| `database/database.module.ts`, `databasePool` | `-c synchronous_commit=… -c plan_cache_mode=force_generic_plan` in the startup packet | unlisted; a session setting | Not sent. `synchronous_commit` is set on the role (`ALTER ROLE … IN DATABASE … SET`), which every backend the proxy opens starts with; boot warns when a connection's differs. `plan_cache_mode` is left at the default: it bought nothing for unnamed statements (below). |
| `database/database.module.ts`, `namedStatements` | every statement a named prepared statement | unlisted at protocol level | Off: statements go unnamed. What that costs is below. |
| `harness/…/postgres-pod-liveness.ts` | a session `pg_advisory_lock`, a `SET tcp_keepalives_*`, `nextval('pod_lock_key')`, on a connection of its own | advisory lock, `SET`, `nextval` | `heartbeat` liveness instead (`postgres-heartbeat-liveness.ts`). |
| `harness/…/postgres-wake-store.ts` | `LISTEN junction_wake` on a connection of its own; `pg_notify` on each add | listening | `PolledWakeStore`: no LISTEN, no NOTIFY. |
| `event-bus/…/postgres-event-bus.ts` | `LISTEN` on four channels on a connection of its own; `pg_notify` on each publish and signal | listening | `PolledEventBus`: no LISTEN, no NOTIFY. Signals go in `bus_signal`. |
| `limits/…/rate-limit-store.sql.ts`, `postgres-rate-limit-store.ts` | `set_config('synchronous_commit', …, true)` in every take, pace, settle and refund, and `SET LOCAL synchronous_commit = off` in `takeMany` | `set_config`, `SET` | Sent only when `JUNCTION_RATE_LIMIT_SYNC_COMMIT` differs from `DATABASE_SYNCHRONOUS_COMMIT`. Both default to `off`, so by default never. |
| `database/migrations.ts` | a session `pg_advisory_lock` and `SET lock_timeout` | advisory lock, `SET` | Migrations take `DATABASE_MIGRATION_URL`, the cluster's writer endpoint, past the proxy. |
| `deployment/…/postgres-deployment-store.ts` | `pg_advisory_xact_lock` | exempt | Unchanged: AWS lists transaction-level advisory locks as not pinning. |

Everything else a grep for session state turns up holds none:
`UPDATE … SET` is an update, not the `SET` command; `FOR UPDATE` and
`SKIP LOCKED` (`postgres-run-watcher-registry.ts`,
`postgres-resource-queue-store.ts`, `postgres-tool-hand-out-store.ts`,
`postgres-collection-store.ts`, `postgres-usage-ledger.ts`) lock rows for
their transaction; `Prepared` (`postgres-harness-store.ts`) builds unnamed
statements. Junction declares no cursors and makes no temporary tables.
The `bigserial` keys of `event`, `bus_signal`, `scheduled_wake` and
`collection_item` advance a sequence from a column default: unlisted, see above.

The longest statement text the harness and integration suites send is
5.5 KB (a rate limiter take; `test/pooled/statement-sizes.ts` records it),
under the 16 KB that pins. Values are bound as parameters, never in the
text, so a long prompt does not lengthen a statement.

## The role's settings

The proxy opens backends as the role in the connection string, and each
starts with the role's per-database defaults. Once, as the database's
owner:

```sql
ALTER ROLE junction IN DATABASE junction SET synchronous_commit = off;
```

Not `plan_cache_mode = force_generic_plan`, which the startup packet sends
when connected directly: it pays for named statements, whose plan is
cached, and behind the proxy there are none (below).

The proxy reuses a backend for as long as it keeps it, so a changed
default reaches the pods as the proxy replaces its backends, not at once.
At boot each pod reads its connection's settings with `current_setting`,
which pins nothing, and warns if they are not what it runs with.
`DATABASE_SYNCHRONOUS_COMMIT` says what the role's default is; it is not
sent.

Self-hosted installs that connect to Postgres directly keep the startup
options: `DATABASE_POOLER=none`, the default.

## Unnamed statements

Junction names every statement so a connection plans it once and runs the
cached generic plan after. `docs/database.md` relies on that for locks: a
cached plan locks only the indexes it uses, so a read of a run, its frames
and its interrupts stays under the sixteen locks a backend keeps to itself.
Planning, generic or not, locks every index of every table it considers.

An unnamed statement is planned every time it runs. `force_generic_plan`
makes that plan generic but does not cache it, so behind the pooler a read
locks every index of its table again: `test/integration/named-statements.test.ts`
asserts at most 2 locks for the cached read of `run`, and one per index
plus the table for the unnamed one, forced generic.

What it costs, measured with the load generator (`junction-loadgen load`,
synthetic model, 120 users for 90 s, 20 ms tools) against one local
Postgres 17 on a laptop, connected directly so only the statements differ,
`synchronous_commit = off` on the role for every run. Runs alternated, two
of each. The offered load is fixed, so the work done is the same and the
cost shows as database CPU and latency:

| | named, generic (`DATABASE_POOLER=none`) | unnamed, forced generic | unnamed, `plan_cache_mode` default |
|---|---|---|---|
| Postgres CPU, mean | 42%, 44% | 86%, 84% | 80%, 85% |
| commits | 292k, 294k | 292k, 291k | 288k, 288k |
| conversations | 601, 602 | 601, 596 | 596, 595 |
| time to first byte, p50 | 5 ms, 5 ms | 9 ms, 10 ms | 8 ms, 11 ms |
| a whole conversation, p50 | 2.5 s, 2.3 s | 2.9 s, 3.0 s | 2.9 s, 3.1 s |

Planning every statement about doubles the database's CPU for the same
work, and adds a few milliseconds to each request. On this laptop there
was CPU to spare, so throughput held; on a writer that is already busy, or
shared, the same planning is the throughput limit, as it was in the
two-million test, where generic plans doubled throughput. Size the writer
for twice the CPU a direct connection would need, or put Junction on a
connection that is a session (`DATABASE_POOLER=none`, past the proxy) when
it is the cluster's main load.

Forcing generic plans for unnamed statements bought nothing measurable, so
the role does not set it. With partitions it would cost: a generic plan
locks every attached partition, a custom one only those it prunes to.

## Liveness

`heartbeat` (`postgres-heartbeat-liveness.ts`) is the Redis liveness's
shape on a table. Each pod writes `pod_heartbeat` with a token of its own
and beats it, `beat_at = now()`, every quarter of
`JUNCTION_LIVENESS_TTL_MS` (8 s), on whichever pooled connection it gets.
A row stale past the TTL, by the database's clock, is claimed by one
conditional UPDATE that clears its token, so of the pods checking at once
exactly one is told the pod has gone and reaps it through the `Reaper`,
whose writes are fenced on attempt and pod as before. The claim sets
`beat_at` to now, so a reaper that dies halfway leaves the row to go stale
and be claimed again. A pod that was only stalled finds its token gone at
its next beat, hands its steps over, and proves itself again under a new
token. A watcher whose own row is not fresh claims nothing.

A killed pod is noticed within the TTL plus a check: under 3 s with a 2 s
TTL in `test/pooled/pooled.test.ts`, where the victim is a process killed
with SIGKILL. Through PgBouncer the `postgres` liveness never notices it:
its session lock lives on in the pooler's server connection.

## Wakes and events

No LISTEN: each pod polls. The bus reads `event` and `bus_signal` past a
`seq` cursor per tick, on any pooled connection; new events kick the
groups that match them, which lease from `event_delivery` as before, and
reach broadcast subscriptions. A `seq` seen out of commit order is kept
as a gap and asked for again for 2 s. The wake dispatcher's wait ends at
its poll interval instead of on a NOTIFY. Both poll every 100 ms while
something arrives and back off to 1 s while nothing does; a publish, a
signal or a wake added on the same pod is heard at once.

From one pod to another, measured by `test/pooled/latency.ts`, two pods
in one process on a laptop, polled through PgBouncer against LISTEN
directly to Postgres. "Busy" sends one every 50 ms; "idle" one every 5 s.

| | polled, busy | LISTEN, busy | polled, idle | LISTEN, idle |
|---|---|---|---|---|
| event, p50 | 55 ms | 2 ms | 500 ms | 3 ms |
| event, p99 | 120 ms | 5 ms | 987 ms | 18 ms |
| wake, p50 | 55 ms | 3 ms | 481 ms | 4 ms |
| wake, p99 | 108 ms | 8 ms | 963 ms | 22 ms |

The idle numbers are the 1 s backoff: a pod that has seen nothing for a
while hears the next thing on its next poll. What that costs is a query
per pod per tick, idle or not: at 1 s, a pod's bus and its dispatcher make
about two queries a second between them while nothing happens.

A publish whose commit lands more than 2 s after its insert loses its
broadcasts and signals (a `shortcut:` in `polled-event-bus.ts`); groups
still lease it from `event_delivery` on their own poll.

## Migrations

Migrations read `DATABASE_MIGRATION_URL`, falling back to `DATABASE_URL`.
Point it at the cluster's writer endpoint, with a role that owns the
schema. The migrator takes a session advisory lock so pods migrating
together apply the set once, and `SET`s `lock_timeout`; through the proxy
both would pin for the length of the migration and still work, through
PgBouncer the lock would not.

## A database on a shared Aurora cluster

The target is a database `junction`, and a role `junction`, on a cluster
other services use too. As the cluster's admin:

```sql
CREATE ROLE junction_owner LOGIN PASSWORD '…';
CREATE ROLE junction LOGIN PASSWORD '…';
CREATE DATABASE junction OWNER junction_owner;
\c junction
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO junction;
ALTER DEFAULT PRIVILEGES FOR ROLE junction_owner IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE ON TABLES TO junction;
ALTER DEFAULT PRIVILEGES FOR ROLE junction_owner IN SCHEMA public GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO junction;
ALTER ROLE junction IN DATABASE junction SET synchronous_commit = off;
```

Migrations run as `junction_owner` on `DATABASE_MIGRATION_URL`; the pods
connect as `junction` through the proxy. The proxy needs a Secrets Manager
secret for `junction` and an auth entry naming it. Size `DATABASE_POOL_MAX`
times pods against the proxy's client connection limit, and the proxy's
`MaxConnectionsPercent` against what the cluster's other users need.

A separate database and role keep the data, the grants and the settings
apart. They do not keep the load apart: one writer instance runs every
database on the cluster, and Junction's load lands on it.

- **Write volume.** A run's steps are many small transactions: a frame
  opened, a lease taken, a tool call written, a release. At the two-million
  load test's rates this was thousands of commits a second. On a shared
  writer that is WAL, CPU and I/O the other databases wait behind. Aurora
  bills I/O per request unless the cluster is on I/O-Optimized.
- **`synchronous_commit = off`.** Per role, so the other databases keep
  durable commits. Junction's commits stop waiting for Aurora's storage
  quorum, and a writer crash or failover can lose its last moments of
  acknowledged writes, whole; the sweeper repairs runs from their rows.
  Aurora's commit is a network round trip to six storage nodes, so the
  saving is larger than on a local disk, and so is what it trades.
- **Vacuum.** `frame` and `interrupt` are rewritten on every step and are
  set to vacuum at 2% dead rows with no cost delay. Autovacuum workers
  (`autovacuum_max_workers`) are shared by the cluster, so Junction's
  tables take workers from the other databases, and theirs from it; a long
  transaction on any database holds back the cleanup of every one, because
  the xmin horizon is cluster-wide. The event log, `bus_signal` (deleted a
  minute after it is written) and `pod_heartbeat` (updated every 2 s per
  pod) add dead rows of their own.
- **Locks.** The lock manager is per instance. Unnamed statements lock
  every index of each table they plan (above), more of them than named
  ones did, and past sixteen a backend goes through the shared lock table.
  Its contention (`LWLock:LockManager`) slows every database on the writer,
  not just this one.
- **Polling.** Each pod polls the bus and the wake outbox at 1 s idle and
  100 ms busy: a few queries a second a pod, around the clock.
- **Readers.** Aurora replicas share the storage, and Junction reads its
  own writes, so it uses the writer only. `run_watcher` is `UNLOGGED`;
  Aurora keeps unlogged tables crash-safe and reachable from the writer
  only, so it costs what a logged table would and readers cannot see it.

Partitioning (`docs/partitioning.md`) changes this in both directions.
Detaching and dropping old partitions instead of deleting rows takes the
largest vacuum load off the shared cluster. But a generic plan locks the
table and every attached partition before pruning, and behind the proxy
every statement is planned anew, so each statement takes those locks every
time instead of from a cached plan; keep few partitions attached. The
partition functions in `deploy/postgres/partition-by-run.sql`, and the
`ALTER TABLE … ATTACH`/`DETACH` they run, take `ACCESS EXCLUSIVE` locks on
the partitioned table: run them as `junction_owner`, past the proxy, at a
quiet hour, because on a shared writer their lock queue also holds up
Junction's own traffic.

## PgBouncer is an approximation

`docker compose --profile pooler up -d --wait` starts PgBouncer in
transaction mode (`pool_mode=transaction`, `max_prepared_statements=0`) on
port 6433, in front of the compose Postgres. It is stricter than the
proxy in one way: what RDS Proxy would pin, PgBouncer breaks outright,
handing the server connection to another client after each transaction,
so a LISTEN hears nothing and a session lock outlives its client. A test
that holds a session fails. It cannot show the other half: PgBouncer
never pins, so a pass says Junction holds no session, not that the proxy
would not pin it. The unknowns at the top are only answered by a proxy.

`test/pooled/pooled.test.ts` runs each session-holding adapter against
its replacement through it, the old one as `test.failing`:

```sh
TEST_DATABASE_URL=postgres://junction:junction@localhost:6433/junction_test \
TEST_POOLED_DATABASE_URL=postgres://junction:junction@localhost:6433/junction_test \
  bun test test/pooled
```

With `JUNCTION_BACKEND=postgres-pooled` and `TEST_DATABASE_URL` on 6433,
the harness, integration and pooled suites ran through PgBouncer: 638 pass,
14 fail. Every failure is a session-holding path, expected to break there:
the LISTEN event bus (6), the session-lock liveness (3), named statements
(2), the LISTEN wake outbox (1) and the migrator's session lock (2). Each
replacement passes. PgBouncer refuses the startup options outright
(`unsupported startup parameter in options: synchronous_commit`), which is
why `DATABASE_POOLER=transaction` sends none.

## Checking a real proxy

1. Turn on the proxy's enhanced logging (`DebugLogging`) for the test; it
   logs each pin with its reason. It logs SQL text, so turn it off after.
2. Run the load generator against pods on `postgres-pooled` for long
   enough to cover a step's whole life: starts, tool calls, retries, a
   pod restarted mid-run.
3. Watch `DatabaseConnectionsCurrentlySessionPinned` in CloudWatch, per
   proxy. It should stay at 0 under load. Anything above 0 is a pin.
4. In the proxy's CloudWatch log group, search for `pinned`; each pin
   message gives its reason. Every one is an answer to one of the unknowns
   at the top.
5. Compare `DatabaseConnections` (backends) with `ClientConnections`. With
   nothing pinned the first should sit well below the second.
6. Kill a pod (`kubectl delete pod --grace-period=0 --force`) and check its
   steps are retaken within about 10 s: the pod that reaps it logs
   `reaped <pod>: n step(s) retried`.

# Partitioning

Junction doesn't partition its tables, but it's built so an operator can:
`run`, `frame`, `interrupt` and `frame_event` can be range-partitioned by run,
with Postgres's own declarative partitioning, without any change to Junction.
`deploy/postgres/partition-by-run.sql` does the conversion. This page covers
why you'd want it, how to choose a period, and how to look after it.

## Why

Nothing deletes a finished run. Its run, frames, interrupts and frame events
stay in Postgres for good, and those four tables grow with every run ever made.
Partitioning by when the run was made gives an operator two things.

**Old data can leave as a whole.** A finished period's partitions can be
detached in one statement each: they become ordinary tables, rows intact, that
the hot path never touches again. From there they can be kept, exported to a
bucket in one sequential `COPY`, or dropped. None of it deletes rows one at a
time. Junction's earlier cold storage did, freezing about 10 run trees a second
while 190 a second were finishing, and its deletes cost a primary that was
already at its CPU limit.

**The tables being written stay small.** Inserts and updates land in the
current period's partition. Older partitions stop changing, so vacuum has
nothing to do in them, and the current period's indexes are a fraction of the
whole.

Partitioning doesn't add write capacity. Every partition is on the same
primary, and the load tests are bound by that primary's CPU. More writes a
second is sharding across primaries (`docs/plans/sharding.md`); the two
combine, since a shard's tables can be partitioned the same way.
(`docs/archival.md` is the older plan to move cold data to a bucket a run tree
at a time; partitioning moves a period at a time instead.)

## What Junction guarantees

The conversion only works because of these, and they hold whether or not a
deployment partitions:

- **Ids begin with the millisecond they were made.** `run_`, then 12 hex of
  milliseconds since the epoch, then 12 random (`newIdValue`). Run ids sort in
  the order runs were made, so a period is a range of run ids.
- **Frame and interrupt ids carry their run:** `frm_{runId}.{12 hex}` and
  `int_{runId}.{12 hex}`. `FrameId.runOf` and `InterruptId.runOf` read the run
  back.
- **Every unique key includes the run.** `frame` and `interrupt` are keyed by
  `(run_id, id)`, `frame_event` by `(run_id, frame_id, seq)`, and the step and
  interrupt keys are `(run_id, key)`. Postgres only partitions a table whose
  unique keys all include the partition key.
- **Every hot statement names the run.** A frame or interrupt found by id is
  found with its run as well (`byIds` in
  `apps/api/src/harness/infrastructure/postgres/run-scoped.ts`), so Postgres
  reads one partition, not all of them. Statements that start from a run
  (loading it for planning, leasing it, opening its frames) name it already.

What doesn't name a run: the sweeper's scans (`dueInterrupts`,
`runsNeedingWake`, `expiredRunningFrames`, lapsed hand-outs), `listRuns`, and
group counts. Each reads every attached partition's index, which is one more
reason to keep few attached.

## The layout

One key and one set of boundaries for all four tables:

| Table | Partitioned on |
|---|---|
| `run` | `id` |
| `frame` | `run_id` |
| `interrupt` | `run_id` |
| `frame_event` | `run_id` |

A run's frames, interrupts and events are in the same period as the run. A
child run made in a later period than its parent is in that later period with
its own rows: a tree can span two periods, and a tree load reads both.

A period is the run ids from its start's bound up to its end's, where the
bound for a moment is `run_` and its milliseconds in 12 hex
(`junction_run_bound` in the script):

| Period starts | Bound |
|---|---|
| 2026-10-01 00:00 UTC | `run_01a0f4c2c400` |
| 2026-11-01 00:00 UTC | `run_01a19467e800` |
| 2026-12-01 00:00 UTC | `run_01a22ee6b000` |

Each table also has a `DEFAULT` partition for ids no range takes: everything
made before the conversion, ids not made by Junction (such as ones a test
makes up), and any period nobody made a partition for in time. Keep it from
growing: attaching a new range scans the default for rows that belong in it,
so a large default makes every attach slow. Having one also rules out
detaching concurrently; see "Keeping it".

## Choosing a period

Choose by how long data stays attached, not by how long it is kept: kept data
can live on in detached tables indefinitely.

| Attached for | Period | Attached partitions per table |
|---|---|---|
| up to 2 weeks | daily | ~15–20 |
| 1–3 months | weekly | ~5–15 |
| longer | monthly | ~5–15 |

Start with weekly unless you have a reason not to.

The limit is locks. Junction runs every statement as a cached generic plan,
and a generic plan locks the table and **every attached partition** before it
prunes to the one it reads; it doesn't lock the pruned partitions' indexes.
Measured on Postgres 17: a read of `run` by id took 2 locks unpartitioned, and
4 with a default and two monthly partitions. A statement touching three
partitioned tables with five partitions each takes about 15; Postgres keeps
16 a connection in its cheap per-connection slots (Postgres 18 lets
`max_locks_per_transaction` raise that), and past them every lock goes through
a shared lock table the whole primary contends on. A year of daily partitions
attached would be about 365 locks a table a statement: don't.

Changing the period later is safe. Partitions are id ranges, so ranges of
different lengths sit side by side; a new period length applies from the next
partition made.

## Converting

On a database Junction has migrated, with nothing writing to it:

```sh
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f deploy/postgres/partition-by-run.sql
```

In one transaction, the script renames each table to `{table}_default`, makes
a partitioned table in its place with the same columns, indexes and
constraints under the same names, and attaches the old table as its default
partition. No row is copied. It also drops `run`'s foreign key from
`parent_run_id` to `run`: with a child run in a later period than its parent,
that key would stop the earlier period ever being detached while the later one
is attached. Runs are never deleted, so the key only ever checked inserts.

Do it before a deployment has much data, if you can. Everything already there
stays in the default partition, and each later attach scans it.

## Keeping it

**Make periods ahead.** Before a period starts, make its partitions:

```sql
SELECT junction_add_run_partition('2026_11', '2026-11-01', '2026-12-01');
```

That makes `run_2026_11`, `frame_2026_11`, `interrupt_2026_11` and
`frame_event_2026_11`, each with its table's storage settings. `frame` and
`interrupt` carry autovacuum settings that a partitioned table can't hold
itself, so they're copied from the default partition. Run it from cron a few
periods ahead (or let `pg_partman` do it). A period nobody made goes to the
default partition rather than failing, but then it's there for good.

**Detach periods past the window.** A period can go once no run in it is still
going:

```sql
SELECT junction_run_partition_detachable('2026_07');   -- false while any run in it is queued, running or waiting
```

A run waiting weeks on an approval keeps its period attached. Then, in this
order, each statement on its own:

```sql
SET lock_timeout = '2s';
ALTER TABLE frame_event DETACH PARTITION frame_event_2026_07;
ALTER TABLE frame_event_2026_07 DROP CONSTRAINT frame_event_frame_fk;
ALTER TABLE interrupt DETACH PARTITION interrupt_2026_07;
ALTER TABLE interrupt_2026_07 DROP CONSTRAINT interrupt_run_id_run_id_fk;
ALTER TABLE frame DETACH PARTITION frame_2026_07;
ALTER TABLE frame_2026_07 DROP CONSTRAINT frame_run_id_run_id_fk;
ALTER TABLE run DETACH PARTITION run_2026_07;
```

The order matters. Postgres won't detach a partition of a table that's
referenced while rows still point at it, and a detached partition keeps its
foreign keys, both the one to the parent table and one to each of its
partitions. Dropping the top-level key (the one named like the parent's) drops
the per-partition copies with it, and then the referenced period can go. The
keys to `tenant` stay on the detached tables; nothing needs them gone.

A detach takes an exclusive lock on the table for an instant: it changes the
catalog, not rows, but it waits for statements already on the table and holds
new ones meanwhile. Hence the `lock_timeout`: on a busy primary it fails
rather than queue every query behind it, and you run it again. Postgres has
`DETACH PARTITION … CONCURRENTLY`, which takes no such lock, but refuses it
while the table has a default partition. Dropping the default partitions buys
it, at a price: a write for a period nobody made a partition for then fails
instead of landing in the default. Only do that with partitions reliably made
well ahead.

Every statement in this section was run as written against a database the
script converted, with a finished run, frame, frame event and interrupt in the
period detached, on Postgres 17.

**What a detached period means.** A run in a detached period isn't found:
`GET /v1/runs/{id}` answers 404, and lists leave it out. The rows are all
still in `run_2026_07` and the rest, as ordinary tables, for whatever reads
history: a reporting replica, a view over the detached tables, or an export.

## Upgrading

Junction's migrations are written against plain tables. Most work unchanged
on partitioned ones: Postgres applies `ALTER TABLE … ADD COLUMN` and
`CREATE INDEX` to every partition. Two don't, and a migration that uses them
fails on a partitioned table: `CREATE INDEX CONCURRENTLY` on the parent, and
constraint changes that can't be expressed on a partitioned table. Run a
release's migrations against a partitioned copy of your database before
upgrading the real one.

The API's test suite passes against a database converted by the script,
except one test that counts the locks a cached plan takes on `run`: that it's
more than 2 is the cost described above.

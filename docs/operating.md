# Operating junction

Which adapters to run it on, where it can be deployed, and how to size it.

## Operating modes

Runs, frames, interrupts, transcripts and policies are in Postgres in
every mode; nothing below moves them. Everything that moves a wake, an
event or a tool call is an adapter behind a port, and a deployment picks
five of them:

- **scheduler**: how a pod is told a run is due
- **liveness**: how the others notice a pod has gone
- **event bus**: how events reach the pods following a run
- **tool transport**: how tool calls reach workers, by pull or by push
- **state store**: where the limiter's buckets, the fair queue and pauses
  live; the only one that is a store rather than a transport

So the same service runs on Postgres alone for a small install, and on
Postgres with RabbitMQ and Redis where throughput matters: the broker
gives wakes and tool calls at-least-once delivery with redelivery the
moment a pod's connection drops, and Redis takes the limiter's bookkeeping
off the primary. `JUNCTION_BACKEND` sets all five together; any one set on
its own wins over it.

| mode | scheduler | liveness | event bus | tool transport | limiter state | for |
| --- | --- | --- | --- | --- | --- | --- |
| `postgres` (default) | `local` | `postgres` | `postgres` | `pull` | `postgres` | one pod, nothing but Postgres |
| `redis` | `redis` | `redis` | `redis` | `redis` | `redis` | any number of pods with Postgres and Redis alone; runs behind a transaction-mode pooler |
| `rabbitmq` | `rabbitmq` | `rabbitmq` | `rabbitmq` | `rabbitmq` | `postgres` | any number of pods with a broker |
| `push` | `push` | `lease` | `postgres` | `pull` | `postgres` | Knative, Cloud Run, Lambda: wakes as HTTP requests from a Postgres outbox |

**The fastest measured combination uses all three**: RabbitMQ for the
scheduler, event bus and tool transport, Postgres for liveness and, as
always, the runs, and Redis for the limiter's state
(`JUNCTION_BACKEND=rabbitmq` with `JUNCTION_STATE_STORE=redis`). That is
what the in-cluster load test runs and where
the numbers under "Performance" in `docs/database.md` were measured. The same test with everything
on Redis and no broker holds about
85% of it, ~995 against ~1,180 `add_random` calls a second; the `postgres`
and `push` modes have not been run at that scale.

Each mode's mechanics and limits, including the pooler constraint on
`postgres` liveness, what Redis must be configured with (AOF,
`noeviction`, `REDIS_CLUSTER=on` for a cluster), how delayed wakes wait
on each transport, and how long each takes to notice a dead pod, are in
`docs/deployment.md` under "Running more than one pod". `docs/runtimes.md`
covers the `push` mode on Kubernetes, Knative, Cloud Run and Lambda.

## Deployment

One image runs everywhere (`apps/api/Dockerfile`). What changes between
hosts is how a pod hears there is work and where a delayed wake waits;
the runs, frames, leases and limits are in Postgres on all of them. A
container runs the entrypoints it is given: `--http` for the API,
`--internal` for wakes only, `--dispatcher` for the push sender,
`--migrate` as a release step. An `internal` container answers nothing but
health and wakes, so a service only the platform can reach is not a second
way into the API.

| where | shape | mode | how |
| --- | --- | --- | --- |
| One container | The image against a Postgres, serving and working in one process. The smallest real deployment, and what `bun run dev` is locally against the repo's Compose stack (Postgres, Redis, RabbitMQ and observability behind profiles). | `postgres` | [Getting started](../CONTRIBUTING.md#getting-started), then [the service key and tenants](deployment.md#the-service-key-and-tenants) |
| Kubernetes, ECS, VMs | Long-lived pods, every one serving and working. RabbitMQ or Redis for more than one pod, or `push` with a small dispatcher Deployment and no broker. A migration Job before each rollout, as a Helm pre-upgrade or Argo CD PreSync hook. | `rabbitmq`, `redis` or `push` | [Running more than one pod](deployment.md#running-more-than-one-pod) and [Kubernetes](deployment.md#kubernetes); without a broker, [Kubernetes and ECS](runtimes.md#kubernetes-and-ecs) |
| Knative | An `http` service for clients and an `internal` one for wakes, delivered through a Broker from the outbox; the sweep from a dispatcher or a CronJob. | `push` | [Knative](runtimes.md#knative) |
| Cloud Run | The same two services; Cloud Tasks holds delayed wakes itself, so nothing runs between requests; Cloud Scheduler runs the sweep. | `push` | [Cloud Run](runtimes.md#cloud-run) |
| Lambda | Three functions from the image's `lambda` target: the API behind a streaming function URL, an advance function invoked per wake through the Lambda Web Adapter, and a small durable timer function that waits out delays. | `push` | [AWS Lambda](runtimes.md#aws-lambda), and [the image and its functions](deployment.md#aws-lambda) |

Whatever the host, three things are the same. Migrations run before the
new code, as a Job or a release step, and a run advanced by a new pod
mid-rollout is fine because every write is fenced on its attempt and pod.
Configuration is one file, read at boot from disk, S3, SSM or Secrets
Manager, that can own every tenant, policy, credential and model
deployment; what it owns, the API refuses to change. And every request
carries the one service key and names its tenant, with the metrics
listener on a second port that must not be reachable from outside the
cluster.

The Kubernetes shape is what the in-cluster load test runs and what
`docs/deployment.md` describes in full. None of the serverless shapes has
been deployed for real yet: the push scheduler, the outbox and the internal
routes are tested locally across two processes, and the Knative, Cloud
Tasks and Lambda senders against stubs of those services. `docs/runtimes.md`
has each one's manifests, as the intended shape rather than a copy of
something running.

## Tuning

The primary's CPU is the limit. Every other part of the stack has headroom
at the throughput the primary allows, so sizing starts from Postgres and
works outward. The sizes below are the in-cluster load test's,
the one configuration measured at
scale; "Performance" in `docs/database.md` has what it holds. Every environment variable the
service reads, with its default and where it is parsed, is in
`docs/environment.md`.

| part | size | and what to watch |
| --- | --- | --- |
| Postgres 18 | 16 CPU, 64 GiB, SSD | pegged at 16/16 at the numbers above; `LWLock/BufferContent` the top wait |
| API pods | 16 × 1.5 CPU, 2 GiB; `DATABASE_POOL_MAX=20`, `JUNCTION_SCHEDULER_CONCURRENCY=64` | 320 connections across the pods |
| Tool workers | 8 × 1 CPU, 64 calls at once | the caller's; sized by the tools |
| RabbitMQ | 4 CPU, 8 GiB | well under its limit once events go only to following pods |
| Redis | 2 CPU | under one core for the limiter and fair queue |

**Pods scale on connections, not CPU.** Each pod holds a pool of
`DATABASE_POOL_MAX` connections and runs `JUNCTION_SCHEDULER_CONCURRENCY`
advances at once over it, so pods × pool is the connection count the
primary sees, and it has to fit `max_connections` with room for a
rollout: old pods draining still hold their pools, and the load test's
100-connection role made runs fail to start during one until the API
waited for the old pods to go. Keep the pool above
`JUNCTION_RESOLVE_BATCHES` (default 12), or resolutions never batch.
`junction_db_pool_wait_seconds` says when a pod wants a bigger pool;
`junction_db_connection_hold_seconds` and `junction_event_loop_delay_seconds`
say whether the time went to the database or to a busy pod. Many small
pools from Lambda or Cloud Run want RDS Proxy or a pooler in transaction
mode, which rules out `postgres` liveness (`docs/runtimes.md`).

**Leave the Postgres settings junction chooses.** Every connection runs
`synchronous_commit` off and forces generic plans; `DATABASE_SYNCHRONOUS_COMMIT=on`
puts durable commits back at the cost of the flush on every write.
`frame` and `interrupt` vacuum at 2% dead rows with no cost delay, set
by migration; the rest are on Postgres's defaults. Postgres 18 is preferred: it lets
`max_locks_per_transaction` raise the sixteen fast-path lock slots a
backend keeps to itself, which a statement over partitioned tables uses
up quickly.

**Partition once the hot tables outgrow their period.** `run`, `frame`,
`interrupt` and `frame_event` grow with every run ever made and nothing
deletes from them. `deploy/postgres/partition-by-run.sql` converts them
to range partitions by run id with no change to junction; choose a period
by how long data stays attached (weekly unless there is a reason not to),
make partitions ahead from cron with `junction_add_run_partition`, and
detach a period in the documented order once
`junction_run_partition_detachable` says no run in it is still going. Keep
few partitions attached: a generic plan locks every attached partition
before pruning, and each counts against the lock budget. A detached
period is an ordinary table to keep, `COPY` to a bucket, or drop
(`docs/partitioning.md`).

**Redis wants AOF and `maxmemory-policy noeviction`.** An evicted key is a
lost reservation, wake or liveness key. A cluster works with
`REDIS_CLUSTER=on`, but each area of keys is one slot, so the limiter and
fair queue stay on one shard however many there are.
RabbitMQ needs no plugin: delayed wakes wait in TTL queues, and
`rabbitmq_event_exchange` only makes dead pods noticed sooner
(`docs/deployment.md`).

**Roll out with a migration Job first.** Migrations run as a Job before
the rollout (a Helm pre-upgrade or Argo CD PreSync hook), the pods read
the deployment config at boot only, and a run advanced by a new pod
mid-rollout is fine: every write is fenced on its attempt and pod.

**When the primary is the limit, read before changing.** `pg_stat_statements`
says which statement's share moved, and sampling `pg_stat_activity` waits
says whether the cores went to locks, buffers or the WAL. Past what one
primary can do, throughput is sharding across primaries
(`docs/plans/sharding.md`, a plan); partitioning does not add write
capacity.


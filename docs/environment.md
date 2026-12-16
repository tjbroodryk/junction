# Environment variables

The reference: every variable the service, the CLI, the observability
package and the load generator read, with the default and the parsing as
the line that reads it has them. Why you would choose one value over
another is in `docs/operating.md` under "Operating modes" and "Tuning", and in
`docs/deployment.md`; this page only says what each one does.

How to read the tables:

- Paths are under `apps/api/src/` unless they start with `packages/`.
- "trimmed" means surrounding whitespace is dropped and a value that is
  then empty counts as unset. A variable not marked trimmed is compared as
  given.
- Every variable is read through a zod shape (`env.ts`, `readEnv`): unset
  or blank is the default, and a value that is set is checked. One that
  does not parse refuses the boot naming the variable, every failing
  variable in one message. A millisecond or count variable is a finite
  number greater than zero (`positive()`), or zero or more where a row
  says so (`nonNegative()`); `0` is not "unset".
- Booleans are `on` or `off` everywhere; anything else refuses the boot. A
  closed set (`memory`, `postgres`, `kms`) refuses any other value the same
  way.
- The service also reads a `.env` file in its working directory: bun loads
  `<cwd>/.env` into the environment before anything runs, and a variable
  already in the environment wins over the file. The image's working
  directory is `/repo/apps/api`, so that is `apps/api/.env`.
- Unless a row says otherwise, a variable is read at boot by every pod
  that builds the application: the `http`, `internal` and `dispatcher`
  entrypoints, the `sweep` entrypoint and `junction sweep`. A `--migrate`
  only process reads `DATABASE_URL` and nothing else.

## The service key and tenancy

Read in `config.ts` (the shape at `:121-137`, `serviceKeys` for the
length). Tenants are named per request in `Junction-Tenant`; nothing about
them is in the environment.

| variable | default | values | what it does |
| --- | --- | --- | --- |
| `JUNCTION_API_KEY` | none; boot refuses without it | trimmed, at least 32 characters | The one key every request but `GET /v1/health` carries as `Authorization: Bearer …`. Whoever holds it acts for any tenant. `config.ts:124` |
| `JUNCTION_API_KEY_NEXT` | unset | trimmed, at least 32 characters | A second key accepted alongside the first, for a rotation: roll it out, move the callers, then make it `JUNCTION_API_KEY`. `config.ts:125` |

## The database

Read in `config.ts` into `JunctionConfig.database`, which
`database/database.module.ts` builds the pool from. Everything but the
transports below lives here in every mode.

| variable | default | values | what it does |
| --- | --- | --- | --- |
| `DATABASE_URL` | none; boot refuses without it | a Postgres connection string | The database. Also what migrations use when `DATABASE_MIGRATION_URL` is unset. A port of `6432`, a host matching `pooler`/`pgbouncer`, or an RDS Proxy endpoint (`*.proxy-*.rds.amazonaws.com`) is taken for a transaction-mode pooler, and `postgres` liveness or event bus, or `DATABASE_POOLER=none`, then logs a warning at boot naming `JUNCTION_BACKEND=postgres-pooled` (`backend.ts:94-122`). `config.ts:132` |
| `DATABASE_POOL_MAX` | `10` | `positive()` | Connections per pod. Multiply by replicas against Postgres' `max_connections`, or, behind RDS Proxy, against the proxy's client connection limit. `config.ts:133` |
| `DATABASE_SYNCHRONOUS_COMMIT` | `off` | `on`/`off` | Whether a commit waits for its WAL flush. Off, a crash of Postgres itself can lose the last fraction of a second of acknowledged writes, whole, and the sweeper repairs runs from their rows. With `DATABASE_POOLER=transaction` it is not sent: it says what the role's default is, and boot warns when the database disagrees (`database/database.module.ts`, `missingSessionSettings`). `config.ts:134` |
| `DATABASE_POOLER` | from the backend (`none`) | `none`, `transaction` | What sits between the pods and Postgres. `none`: a connection is a session, so the pool sends `synchronous_commit` and `plan_cache_mode` in the startup packet and names every statement (cached generic plans). `transaction`: a transaction-mode pooler such as RDS Proxy or PgBouncer, so nothing a session would keep is sent; statements go unnamed, `synchronous_commit` comes from `ALTER ROLE … SET` and `plan_cache_mode` stays the server's, and the wake outbox polls instead of listening (`harness/harness.module.ts:474`). See `docs/rds-proxy.md`. `config.ts:167` |

## The backend and its five adapters

`JUNCTION_BACKEND` names a set of defaults for the five transport
settings and `DATABASE_POOLER` (above). Each can be set on its own, and then wins; the boot
log prints what each resolved to (`boot/boot.ts:89-90`). Resolution is
`chosen()` in `backend.ts:62-67`: the setting's own value, trimmed, else
the backend's entry in `BACKENDS` (`backend.ts:41-55`). An unknown value
for any of them refuses the boot.

| variable | default | values | what it does |
| --- | --- | --- | --- |
| `JUNCTION_BACKEND` | `postgres` | trimmed; `postgres`, `redis`, `rabbitmq`, `push`, `postgres-pooled` | What the five settings below and `DATABASE_POOLER` default to, together. `backend.ts:65` |
| `JUNCTION_SCHEDULER` | from the backend | trimmed; `local`, `rabbitmq`, `redis`, `push` | Who delivers "advance this run": a timer in the pod, a broker, or an HTTP request to `/v1/internal/wake` (the push group below). `harness/harness.module.ts:250-280` |
| `JUNCTION_LIVENESS` | from the backend | trimmed; `postgres`, `rabbitmq`, `redis`, `heartbeat`, `lease` | How a pod proves it is alive so the others retake its steps: a Postgres session lock (needs a direct connection, not a transaction-mode pooler), a broker connection, a Redis key with a TTL, a `pod_heartbeat` row beaten on any pooled connection, or nothing but the leases running out. `harness/harness.module.ts:287-307` |
| `JUNCTION_EVENT_BUS` | from the backend | trimmed; `memory`, `postgres`, `postgres-poll`, `rabbitmq`, `redis` | What carries run and interrupt events between pods. `postgres` announces with NOTIFY to a LISTEN connection per pod; `postgres-poll` uses the same tables with no LISTEN, each pod polling them (100 ms busy, backing off to 1 s idle), for a transaction-mode pooler. `memory` is never a backend default; set on its own it reaches this pod only, and is warned about in production. `event-bus/event-bus.module.ts:22-39` |
| `JUNCTION_TOOL_TRANSPORT` | from the backend | trimmed; `pull`, `rabbitmq`, `redis`, `lambda` | How a queue's tool calls reach workers: workers lease over HTTP, a message per call on the broker or a Redis stream, or an async Lambda invoke. `harness/harness.module.ts:302-319` |
| `JUNCTION_STATE_STORE` | from the backend | trimmed; `postgres`, `redis` | Where the rate limiter's buckets, the fair queue and run pauses live. `limits/limits.module.ts:29-38` |

What each backend sets (`backend.ts:41-55`):

| `JUNCTION_BACKEND` | scheduler | liveness | event bus | tool transport | state store | pooler |
| --- | --- | --- | --- | --- | --- | --- |
| `postgres` | `local` | `postgres` | `postgres` | `pull` | `postgres` | `none` |
| `redis` | `redis` | `redis` | `redis` | `redis` | `redis` | `none` |
| `rabbitmq` | `rabbitmq` | `rabbitmq` | `rabbitmq` | `rabbitmq` | `postgres` | `none` |
| `push` | `push` | `lease` | `postgres` | `pull` | `postgres` | `none` |
| `postgres-pooled` | `push` | `heartbeat` | `postgres-poll` | `pull` | `postgres` | `transaction` |

Any adapter resolving to `rabbitmq` needs `RABBITMQ_URL` (event bus group);
any resolving to `redis` needs `REDIS_URL` (state store group). Every
adapter reads its connection through `rabbitFromEnv` or `redisFromEnv`
(`backend.ts:55-62`), so boot refuses once, naming the setting that asked.

## The scheduler and advance

Read in `harness/harness.module.ts` (`harnessRuntimeFromEnv`; the shape
is at `:350-368`).

| variable | default | values | what it does |
| --- | --- | --- | --- |
| `JUNCTION_SCHEDULER_CONCURRENCY` | `64` with `local`; `16` with `rabbitmq`, `redis` or `push` | `positive()` | Advances in flight at once per pod. Local is higher because an advance making a model call holds its slot for the call, and a tool call parks instead. `harness/harness.module.ts:358` |
| `JUNCTION_ADVANCE_BUDGET_MS` | `120000` | `positive()`, ms | An advance with a deadline (a Lambda timeout, a request deadline) starts no step with less than this left and hands the run back instead. `JUNCTION_REQUEST_DEADLINE_MS` must be longer, or boot refuses (`:327-330`). `harness/harness.module.ts:365` |
| `JUNCTION_SHUTDOWN_GRACE_MS` | `20000` | `positive()`, ms | On SIGTERM, how long running steps may finish before they are handed over. Keep it under the pod's termination grace period. `harness/harness.module.ts:369` |

## Leases

Read in `leases.ts` (`leasesFromEnv`), once for the service's config and
once for the harness, so every lease is one setting in one file. How long
a claim may go unrenewed before another pod, or the sweeper, may take it.
With `lease` liveness (Lambda) the run and frame leases are also how a
dead pod is noticed, so shorter is faster recovery for more writes.

| variable | default | values | what it does |
| --- | --- | --- | --- |
| `JUNCTION_RUN_LEASE_MS` | `60000` | `positive()`, ms | A run, held by the pod advancing it. `leases.ts:27` |
| `JUNCTION_FRAME_LEASE_MS` | `90000` | `positive()`, ms | A step. `leases.ts:28` |
| `JUNCTION_TOOL_LEASE_MS` | `300000` | `positive()`, ms | A tool call handed to a worker on a push transport (`rabbitmq`, `redis`, `lambda`), before it goes out again unless the worker resolves or renews it. `leases.ts:29` |
| `JUNCTION_RESERVATION_LEASE_MS` | `600000` | `positive()`, ms | A rate-limit reservation, before it is refunded. Err long: expiring one whose call is running double-counts the take. `leases.ts:30` |

## Liveness

The adapter is `JUNCTION_LIVENESS` above. Two knobs of its own.

| variable | default | values | what it does |
| --- | --- | --- | --- |
| `JUNCTION_LIVENESS_CHECK_MS` | `2000` | `positive()`, ms | How often a pod checks the others and renews its own proof. `harness/harness.module.ts:376` |
| `JUNCTION_LIVENESS_TTL_MS` | `8000` | `positive()`, ms | `heartbeat` only: how stale a pod's row may get before another pod claims it as gone. A pod beats every quarter of it. A dead pod is noticed within the TTL plus one check. `harness/harness.module.ts:377` |

## The event bus

The adapter is `JUNCTION_EVENT_BUS` above. These two are RabbitMQ's
settings for every adapter that uses it: the event bus, and the scheduler,
liveness and tool transport as `rabbitmq`.

| variable | default | values | what it does |
| --- | --- | --- | --- |
| `RABBITMQ_URL` | none; required by any adapter resolving to `rabbitmq` | trimmed; an AMQP URL | The broker. `backend.ts:61` |
| `RABBITMQ_PREFIX` | `junction` | trimmed | Prefixes every exchange and queue, so two installs can share a vhost. `backend.ts:61` |

## Tool transport and workers

The adapter is `JUNCTION_TOOL_TRANSPORT` above; `docs/tool-workers.md` has
the worker side.

| variable | default | values | what it does |
| --- | --- | --- | --- |
| `JUNCTION_LAMBDA_TOOL_FUNCTION` | none; required with `JUNCTION_TOOL_TRANSPORT=lambda` | trimmed; a function name or alias, `{queue}` replaced with the queue name | The function a queue's calls are invoked on (`harness/infrastructure/push/lambda-tool-sender.ts:8-9`). `harness/harness.module.ts:315` |

The lease a worker on a push transport holds a call under is
`JUNCTION_TOOL_LEASE_MS`, in the leases group.

## The limiter and state store

`JUNCTION_STATE_STORE` chooses the store (backend group); these are
Redis's settings and the limiter's own knobs. The resolve batches are the
Postgres harness store's, read in `resolveBatchesFromEnv`
(`harness/harness.module.ts:396-404`) with defaults from
`harness/infrastructure/postgres/postgres-harness-store.ts:58`.

| variable | default | values | what it does |
| --- | --- | --- | --- |
| `REDIS_URL` | none; required by any adapter resolving to `redis` | trimmed; a Redis URL | The process's one Redis client (`redis.module.ts`), every Redis adapter's. A primary, or with `REDIS_CLUSTER=on` any node of a cluster; AOF and `maxmemory-policy noeviction` (`docs/metering.md`). `backend.ts` |
| `REDIS_CLUSTER` | `off` | `on`/`off` | `on` for a Redis Cluster: ElastiCache with cluster mode enabled, or Serverless (`docs/deployment.md`). `backend.ts` |
| `REDIS_PREFIX` | `junction` | trimmed | Prefixes every key, so two installs can share a server. `backend.ts` |
| `JUNCTION_RATE_LIMIT_SYNC_COMMIT` | `off` | `on`/`off` | Whether a take, settle or refund waits for its commit to reach disk. A key's lock is held until the commit, so this bounds how many calls a hot key admits a second; off, a Postgres crash can let a key admit a little over its limit just after. `config.ts:129` |
| `JUNCTION_RESOLVE_BATCHES` | `12` | `positive()`, floored | Statements of resolutions (workers' tool results and the rest) a pod has out at once; those arriving meanwhile go together in the next. Keep it below `DATABASE_POOL_MAX`, or they never batch. `harness/harness.module.ts:371` |
| `JUNCTION_RESOLVE_BATCH_MAX` | `20` | `positive()`, floored | The most resolutions in one statement; a batch holds its rows until it commits. `harness/harness.module.ts:372` |
| `JUNCTION_RESOLVE_BATCH_WAIT_MS` | `5` | `nonNegative()`, ms; `0` never waits | How long a short batch waits for more while another is out. `harness/harness.module.ts:373` |
| `JUNCTION_RESOLVE_BATCH_WAIT_FROM` | half of `JUNCTION_RESOLVE_BATCHES`, rounded up (`6`) | `positive()`, floored | Only wait while this many batches are out, so a quiet pod never waits. `harness/harness.module.ts:374` |

A reservation's lease is `JUNCTION_RESERVATION_LEASE_MS`, in the leases group.

## The push scheduler and serverless

Read when `JUNCTION_SCHEDULER` resolves to `push` (`harness/harness.module.ts:264-276`,
`pushSender` at `:380-396`), except `JUNCTION_INTERNAL_TOKEN`,
`JUNCTION_REQUEST_DEADLINE_MS`, `JUNCTION_HOLD_WAITS_MS` and
`JUNCTION_ENTRYPOINTS`, which are read in every mode. `docs/runtimes.md`
has each runtime's recipe.

| variable | default | values | what it does |
| --- | --- | --- | --- |
| `JUNCTION_PUSH_SENDER` | `http` | trimmed; `http`, `lambda`, `cloud-tasks` | How a wake is sent, and what `JUNCTION_PUSH_TARGET` is. `harness/harness.module.ts:361` |
| `JUNCTION_PUSH_TARGET` | none; required with `push` | trimmed. With `http`, a URL: a broker that answers at once, or a pod that does the work in the request. With `lambda`, the advance function's name or alias: the API image with `JUNCTION_ENTRYPOINTS=internal`; the timer in `deploy/lambda/timer` reads it too. With `cloud-tasks`, the `/v1/internal/wake` the tasks call | Where wakes go. `harness/harness.module.ts:390` |
| `JUNCTION_PUSH_DELIVERY` | `queue` | trimmed; `queue`, `direct` | With the `http` sender, whether the receiver does the work in the request (`direct`) or acknowledges and does it later (`queue`). `harness/harness.module.ts:362` |
| `JUNCTION_LAMBDA_TIMER_FUNCTION` | unset | trimmed; a function name or alias | With the `lambda` sender, the durable timer in `deploy/lambda/timer` for delayed wakes; without it they wait in the outbox for a dispatcher. `harness/harness.module.ts:363` |
| `JUNCTION_CLOUD_TASKS_QUEUE` | none; required with the `cloud-tasks` sender | trimmed; `projects/…/locations/…/queues/…` | The queue wakes are enqueued on. `harness/harness.module.ts:399` |
| `JUNCTION_CLOUD_TASKS_SERVICE_ACCOUNT` | unset | trimmed; a service account email | The identity the task calls with (an OIDC token), for a target that requires one. `harness/harness.module.ts:364` |
| `JUNCTION_DELIVER_ON_REQUESTS` | `on` | `on`/`off`. Forced off with `JUNCTION_PUSH_SENDER=http` and `JUNCTION_PUSH_DELIVERY=direct` | Requests send what has come due on their way out, so a deployment with nothing running between requests still moves. `harness/harness.module.ts:360` |
| `JUNCTION_INTERNAL_TOKEN` | unset; boot refuses without it when the scheduler is `push` | trimmed | What `/v1/internal/*` checks, as `x-junction-token` or the body's `token`, never the service key. Without one those routes do not exist (`harness/application/pushed-work.ts:9`). Sent with every wake. `harness/harness.module.ts:264,359` |
| `JUNCTION_REQUEST_DEADLINE_MS` | none (no platform deadline) | `positive()`, ms | How long the platform lets a request run when the request does not say (`x-junction-deadline`). Must exceed `JUNCTION_ADVANCE_BUDGET_MS` or boot refuses. `harness/harness.module.ts:366` |
| `JUNCTION_HOLD_WAITS_MS` | `0` | `nonNegative()`, ms | A run's next wake this close is waited for in the request already running it instead of being sent and started cold. `harness/harness.module.ts:367` |
| `JUNCTION_ENTRYPOINTS` | `migrate,http` | trimmed comma list of `migrate`, `sweep`, `http`, `internal`, `dispatcher` | What this process runs, when the command line names nothing (`--http`, `-e internal`). A flag on the command line makes this ignored. `boot/boot.ts:41` |

## HTTP

`PORT` and CORS are in `config.ts`; the body limit in `boot/boot.ts`. The
product listens on `PORT`; the scrape endpoint is a separate listener on
`OTEL_EXPORTER_PROMETHEUS_PORT` and must never be reachable from the
internet.

| variable | default | values | what it does |
| --- | --- | --- | --- |
| `PORT` | `3002` | `positive()` | The product surface. The Lambda image sets `8080` (`apps/api/Dockerfile:96`). `config.ts:122` |
| `JUNCTION_CORS_ORIGIN` | any origin | comma-separated origins, each trimmed; unset or empty means any | The `http` entrypoint's CORS origins (`boot/entrypoints/http.entrypoint.ts:10`). `config.ts:123` |
| `JUNCTION_BODY_LIMIT` | `10mb` | trimmed; a `bytes` string (`10mb`, `512kb`) or a byte count | The largest JSON or form body. A run carries its definition, so a workflow of agents with real prompts is past Express's 100kb default. `boot/boot.ts:77` |
| `JUNCTION_STREAM_RETENTION_MS` | `86400000` (a day) | `positive()`, ms | How long a finished run's streamed chunks are kept; after, a turn is rebuilt from its stored message. A run still going keeps its log however long it waits. Default from `harness/application/stream-log.ts:34`. `harness/harness.module.ts:370` |

## Observability and metrics

Read in `packages/observability/src/config.ts` (`telemetryConfigFromEnv`;
the shape is at `:150-168`), by the pods that run a service entrypoint
(`boot/boot.ts:68`); a `--migrate` or `--sweep` only process starts no
telemetry. Tracing and metrics are on unless turned off, pointed at
localhost. Every variable is `OTEL_*`: the standard ones mean what the
OpenTelemetry specification says, and the two that are this package's own
(`OTEL_EXPORTER_PUSHGATEWAY_ENDPOINT`, `OTEL_FLUSH_ON_RESPONSE`) are named
the same way. The same reading rules as the service's: a value that does
not parse refuses the boot naming the variable.

| variable | default | values | what it does |
| --- | --- | --- | --- |
| `OTEL_SERVICE_NAME` | `@junction/api` | trimmed | `service.name` on every span and the `service` label on every series. `packages/observability/src/config.ts:151` |
| `OTEL_RESOURCE_ATTRIBUTES` | unset | `key=value,key=value`, each trimmed | Three keys are read: `service.version` (`dev` when unset; on every span and OTLP metric), `service.instance.id` (this process, see below) and `deployment.environment.name` (else `NODE_ENV`). `packages/observability/src/config.ts:152` |
| `OTEL_TRACES_EXPORTER` | `otlp` | trimmed; `otlp`, `none` | Whether spans are recorded and exported. `packages/observability/src/config.ts:154` |
| `OTEL_TRACES_SAMPLER_ARG` | `1` | a number from `0` to `1` | Fraction of root traces kept; children follow their parent. `packages/observability/src/config.ts:155` |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | `http://localhost:4318` | trimmed; an OTLP/HTTP root; `/v1/traces` is appended | Where spans go. `packages/observability/src/config.ts:156` |
| `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` | `<OTEL_EXPORTER_OTLP_ENDPOINT>/v1/metrics` | trimmed; a full URL | Where metrics go with `OTEL_METRICS_EXPORTER=otlp`. `packages/observability/src/config.ts:157` |
| `OTEL_METRICS_EXPORTER` | `prometheus` | trimmed; `prometheus`, `pushgateway`, `otlp`, `none` | A Prometheus endpoint on `OTEL_EXPORTER_PROMETHEUS_PORT`, pushes to a Pushgateway, OTLP to a collector beside the process, or nothing. `pushgateway` without `OTEL_EXPORTER_PUSHGATEWAY_ENDPOINT` logs an error and exports nothing (`telemetry.ts:55-58`). `packages/observability/src/config.ts:158` |
| `OTEL_EXPORTER_PROMETHEUS_PORT` | `9465` | `positive()` | The scrape listener. `packages/observability/src/config.ts:159` |
| `OTEL_EXPORTER_PROMETHEUS_HOST` | `0.0.0.0` | trimmed; an address | What the scrape listener binds. `packages/observability/src/config.ts:160` |
| `OTEL_EXPORTER_PUSHGATEWAY_ENDPOINT` | unset | trimmed; a Pushgateway URL | For `pushgateway`. Each process pushes to its own group and deletes it on shutdown. `packages/observability/src/config.ts:161` |
| `OTEL_METRIC_EXPORT_INTERVAL` | `15000` | `positive()`, ms | How often a long-lived process pushes, for `pushgateway` and `otlp`. `packages/observability/src/config.ts:162` |
| `OTEL_FLUSH_ON_RESPONSE` | `off` | `on`/`off` | `on`: every response but health waits (up to 2s) for spans and pushed metrics to be sent, for a runtime that freezes the process once it has answered. `packages/observability/src/config.ts:163` |
| `AWS_LAMBDA_LOG_STREAM_NAME`, `AWS_LAMBDA_FUNCTION_NAME` | set by Lambda | as Lambda sets them | Without `service.instance.id`, the instance id is `<function>-<hex of the log stream>` when the stream is set, because a sandbox's hostname and pid are not its own. `packages/observability/src/config.ts:224-229` |
| `HOSTNAME`, `POD_NAME` | set by the runtime | as given | The instance id after the Lambda names, in that order, then `local-<pid>`. `packages/observability/src/config.ts:230` |
| `NODE_ENV` | `development` for telemetry | `production` is the value that matters | The `deployment.environment.name` on spans and the `environment` label on series, when the resource attributes do not say (`packages/observability/src/config.ts:200`). In production a `memory` vault refuses boot (`config.ts:170`) and a `memory` event bus warns (`backend.ts:82`). The image sets `production` (`apps/api/Dockerfile:56`). |

The OTLP exporter library reads its own settings as well:
`OTEL_EXPORTER_OTLP_HEADERS`, `_TIMEOUT`, `_COMPRESSION`, `_CERTIFICATE`,
`_CLIENT_CERTIFICATE` and `_CLIENT_KEY` (`@opentelemetry/otlp-exporter-base`).
Nothing in this repository reads them, so they are not in the table.

## Migrations

| variable | default | values | what it does |
| --- | --- | --- | --- |
| `DATABASE_MIGRATION_URL` | `DATABASE_URL` | a Postgres connection string | Where the `migrate` entrypoint (`boot/entrypoints/migrate.entrypoint.ts:15`) and `junction migrate` (`cli/migrate.ts:11`; `--database-url` wins) apply Drizzle's migrations. Behind RDS Proxy, point it at the cluster's writer endpoint: the migrator holds a session advisory lock and sets `lock_timeout`, both session state. The entrypoint runs before everything else in a process, so `--migrate --http` (the default) serves a schema that is there. |
| `DATABASE_URL` | none; the job refuses without either | a Postgres connection string | Used for migrations when `DATABASE_MIGRATION_URL` is unset. |

## The deployment config source

| variable | default | values | what it does |
| --- | --- | --- | --- |
| `JUNCTION_DEPLOYMENT_CONFIG` | unset: every tenant is configured over the API | trimmed; `s3://bucket/key`, `ssm:<name>`, `aws-sm:<name>`, `file:<path>`, a path starting with `/` or `.`, or the YAML/JSON itself (`deployment/application/sources.ts:21-34`) | The platform's models, aliases, credentials, policies and plugins and, with a `tenants:` section, its tenants, whose API writes are then refused. Read once at boot (`core.module.ts:44`); `junction config check` falls back to it (`cli/deployment.ts:11`). `docs/deployment.md`. `config.ts:134` |

A config may name any environment variable with `${env:NAME}`; the
variable must be set and non-empty or the load fails
(`deployment/application/sources.ts:70-73`). `s3://`, `ssm:` and `aws-sm:`
sources, and `${ssm:…}`/`${aws-sm:…}` references, use the AWS SDK's own
region and credential environment.

## Platform credentials

Read in `config.ts` (`envProviderKeysFromEnv`). The platform's own
provider keys, spent only for tenants whose `keyMode` allows it; the
deployment config's `platform.credentials` take precedence. Tenant
credentials never come from here.

| variable | default | values | what it does |
| --- | --- | --- | --- |
| `ANTHROPIC_API_KEY` | unset | trimmed | Anthropic. `config.ts:109` |
| `OPENAI_API_KEY` | unset | trimmed | OpenAI. `config.ts:110` |
| `GOOGLE_GENERATIVE_AI_API_KEY` | unset | trimmed | Google. `config.ts:111` |
| `AZURE_API_KEY`, `AZURE_RESOURCE_NAME` | unset | trimmed; both or neither | Azure OpenAI. One without the other is ignored, so a half-configured provider fails at the first call, not at boot. `config.ts:112-113` |
| `AZURE_API_VERSION` | `2024-10-01-preview` | trimmed | The Azure API version. `config.ts:114` |
| `OPENAI_COMPATIBLE_API_KEY`, `OPENAI_COMPATIBLE_BASE_URL` | unset | trimmed; both or neither; trailing slashes stripped from the URL | An OpenAI-compatible endpoint. `config.ts:115-116` |
| `TYPESAFE_API_KEY` | unset | trimmed | TypeSafe's Jev (`docs/models.md`). `config.ts:117` |
| `BEDROCK_REGION` | unset | trimmed; an AWS region | Bedrock on the service's own AWS identity (task role, IRSA, `AWS_*`); there is no key. `config.ts:118` |

## The vault

Read in `config.ts` (`vault`, after the shape). Where tenant secrets are
sealed is a security choice made on its own; `JUNCTION_BACKEND` does not
touch it.

| variable | default | values | what it does |
| --- | --- | --- | --- |
| `JUNCTION_VAULT` | `memory` | trimmed; `memory`, `postgres`, `kms`; anything else refuses boot | `memory` forgets every tenant key on restart and refuses to boot with `NODE_ENV=production`; `postgres` seals rows under `JUNCTION_VAULT_KEY`; `kms` under data keys from AWS KMS. Both keep the sealed rows in Postgres. `config.ts:130` |
| `JUNCTION_VAULT_KEY` | unset; required with `postgres` | trimmed; 32 bytes, base64 (`openssl rand -base64 32`) | The local master key. Kept with `kms` too, to read rows sealed before the move. `config.ts:131` |
| `JUNCTION_VAULT_KEY_PREVIOUS` | none | comma-separated keys, each trimmed | Older local keys, read with but never written with. `config.ts:132` |
| `JUNCTION_KMS_KEY_ID` | unset; required with `kms` | trimmed; a key id, ARN or alias | The KMS key. Region and credentials come from the AWS SDK's own environment. `config.ts:133` |

## The CLI

`junction` (`cli/main.ts`, `dist/cli/main.js` in the image). `junction sweep`
builds the application the way a pod does (`boot/entrypoints/sweep.entrypoint.ts:15-16`)
and so reads the whole service environment above.

| variable | default | values | what it does |
| --- | --- | --- | --- |
| `JUNCTION_URL` | `http://localhost:3002` | a URL; trailing slashes stripped | Where the live commands (`run`, `watch`, `show`, `runs`, `stream`, `resolve`, `cancel`, `replay`, `group`, `emit`) call the API. `cli/live.ts:27` |
| `JUNCTION_API_KEY` | none; the live commands refuse without it | as given | The service key the live commands send. `cli/live.ts:28` |
| `JUNCTION_TENANT` | `cli` | trimmed | The tenant the live commands name in `Junction-Tenant`; the first request naming it creates it. `cli/live.ts:31` |
| `DATABASE_URL` | none | a Postgres connection string | `junction migrate`, unless `--database-url`. `cli/migrate.ts:11` |
| `JUNCTION_DEPLOYMENT_CONFIG` | none | a source, as above | `junction config check` with no source argument. `cli/deployment.ts:11` |
| `NO_COLOR` | unset | present at all, even empty, turns colour off | No ANSI colour in the output; colour is also off when stdout is not a TTY. `cli/render.ts:3` |

## The load generator

`packages/loadgen` (`bun src/main.ts <mode>`, or the image's `loadgen`
target). Every flag below wins over its variable. The SDK
(`packages/sdk`) reads nothing from the environment: its client, workers and
transports take every setting as an argument.

| variable | default | values | what it does |
| --- | --- | --- | --- |
| `JUNCTION_URL` | `http://localhost:3002` | a URL; trailing slashes stripped | The API, for every mode; `--url` wins. `packages/loadgen/src/main.ts:79` |
| `JUNCTION_API_KEY` | none; modes that need it exit 2 without | as given | The service key; `--api-key` wins. `packages/loadgen/src/main.ts:80` |
| `JUNCTION_TENANT` | unset: a tool worker serves every tenant's calls | as given | The tenant runs are started for and a worker serves; `--tenant-id` wins. `packages/loadgen/src/main.ts:81` |
| `JUNCTION_METRICS_URL` | `http://localhost:9465/metrics` | a URL | The API's scrape endpoint, for the `verify` and `load` modes; `--metrics-url` wins. `packages/loadgen/src/main.ts:60` |
| `DATABASE_URL` | unset | a Postgres connection string | The API's database, for the `workflow` mode's checks; `--database-url` wins. `packages/loadgen/src/main.ts:144` |
| `RABBITMQ_URL`, `RABBITMQ_PREFIX` | `''`, unset (prefix `junction` in the SDK, `packages/sdk/src/rabbitmq.ts:26`) | an AMQP URL; a prefix | `tool-worker --tool-transport rabbitmq`: calls arrive through the broker, every tenant's on the one queue. `packages/loadgen/src/main.ts:125` |
| `REDIS_URL`, `REDIS_PREFIX` | `''`, unset (prefix `junction` in the SDK, `packages/sdk/src/redis.ts:36`) | a Redis URL; a prefix | `tool-worker --tool-transport redis`: the same through Redis. `packages/loadgen/src/main.ts:127` |
| `HOSTNAME` | the pid | as given | Names a tool worker (`tool-worker-<host>`). `packages/loadgen/src/workflow-load.ts:211` |

## Set but not read

Set in `apps/api/Dockerfile` and read by other software,
not by anything in this repository:

- `AWS_LWA_PORT`, `AWS_LWA_READINESS_CHECK_PATH`, `AWS_LWA_INVOKE_MODE`,
  `AWS_LWA_PASS_THROUGH_PATH` (`apps/api/Dockerfile:97-100`): the Lambda
  Web Adapter's.
- `TURBO_TELEMETRY_DISABLED`, `TURBO_NO_UPDATE_NOTIFIER`
  (`apps/api/Dockerfile:42-43`): turbo's, in the build stage only.
- `JUNCTION_OTLP_UPSTREAM` (named in `apps/api/Dockerfile:88`): read by the
  Lambda image's collector extension through `deploy/lambda/collector.yaml:25`.

Every variable in `apps/api/.env.example` is read.

The k6 scripts (`load/k6`) read the same three names as the load
generator, through k6's `__ENV`: `JUNCTION_URL`, `JUNCTION_API_KEY` and
`JUNCTION_TENANT` (`load/k6/lib.js:14-16,45`), plus their own knobs
(`VUS`, `DURATION`, `SYNTHETIC_*`, documented in each script).

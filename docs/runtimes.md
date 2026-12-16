# Running junction on different runtimes

One image runs everywhere (`apps/api/Dockerfile`). What changes between a
Kubernetes cluster, Knative, Cloud Run and Lambda is how a pod hears
there is work, where a delayed wake waits until it is due, and how often
the pod is allowed to run when nobody is asking it anything. Every
other part, the runs, frames, leases and rate limits, is in Postgres and is
the same on all of them.

The short version:

| Runtime | `JUNCTION_SCHEDULER` | `JUNCTION_PUSH_SENDER` (`_DELIVERY`) | Delayed wakes wait in | The sweep runs from | `JUNCTION_LIVENESS` |
| --- | --- | --- | --- | --- | --- |
| Kubernetes, ECS, VMs | `rabbitmq`, `redis` or `local` (one pod) | — | RabbitMQ, Redis, or a timer | every pod's timer, under the sweep lease | `postgres`, `rabbitmq` or `redis` |
| Kubernetes without a broker | `push` | `http` (`direct`) | the outbox, sent by a dispatcher pod | the dispatcher's timer | `postgres` |
| Knative | `push` | `http` (`queue`, a Broker) | the outbox | a dispatcher, or a CronJob | `lease` |
| Cloud Run | `push` | `cloud-tasks` | Cloud Tasks | Cloud Scheduler | `lease` |
| Lambda | `push` | `lambda` | a durable function per wake | EventBridge Scheduler | `lease` |

The first row is what `docs/deployment.md` describes and nothing here
changes it. The rest use the pieces below.

None of the serverless setups has been deployed yet. The push scheduler,
the outbox, the internal routes and the dispatcher are tested locally,
two pods included (one serving the API, one running `internal` and taking
every wake over HTTP, `bun run e2e` green against it). The Lambda, Cloud
Tasks and Knative senders are tested against stubs of those services, not
the services themselves. The manifests below are the intended shape, not
copies of something running.

## The pieces

### Work as an HTTP request

A pod takes work at four routes, all POST:

| Route | Body | Does |
| --- | --- | --- |
| `/v1/internal/advance` | `{ runId }` | advances a run until it parks or the deadline nears |
| `/v1/internal/drain` | `{ resourceKey }` | admits waiters on a rate-limited resource |
| `/v1/internal/sweep` | `{}` | one sweep, then sends whatever wakes are due |
| `/v1/internal/wake` | any of the three with `kind` | the same, for a sender with one address |

`/v1/internal/wake` also takes a structured CloudEvent with the wake as its
`data`, which is what a Knative Trigger delivers.

They answer only to `JUNCTION_INTERNAL_TOKEN`, as the `x-junction-token`
header or a `token` in the body. The body is there for Lambda, whose async
payloads have no headers, and for Cloud Tasks and Cloud Run, which use
`Authorization` for their own tokens. Without the variable set the routes
404. The service key does not open them.

Each request has a deadline: `x-junction-deadline` in epoch milliseconds
when the sender knows it, otherwise `JUNCTION_REQUEST_DEADLINE_MS` from
when it arrived. Set that a minute under the platform's request timeout.
An advance starts no step with less than `JUNCTION_ADVANCE_BUDGET_MS` (two
minutes) left; it hands the run back with a wake for a fresh request. The
budget has to fit inside the deadline, so a deadline shorter than the
budget stops the boot, and a request carrying one gets a 400.

A pod that is shutting down answers 503 with `retry-after`, which every
platform here retries.

### Entrypoints

A pod runs the entrypoints it is given (`docs/deployment.md` has the
whole list): `--http` for the API, `--internal` for `/v1/health` and
`/v1/internal/*` only, `--dispatcher` for the always-on dispatcher,
`--migrate` as a release step. On a platform where the command is awkward
to set, `JUNCTION_ENTRYPOINTS=internal` does the same.

`internal` 404s everything but those routes, so a function or service that
only the platform calls cannot be used as a second way into the API. Most
setups below run one `http` deployment for clients and one `internal` for
wakes, so a burst of advances scales without touching the API's capacity,
and an API request never waits behind a 14-minute advance.

### The outbox and the senders

With `JUNCTION_SCHEDULER=push`, every wake the harness schedules is written
to `scheduled_wake` first, then sent by a `WakeSender`:

| `JUNCTION_PUSH_SENDER` | A send is | Holds delays itself |
| --- | --- | --- |
| `http` with `JUNCTION_PUSH_DELIVERY=queue` | a POST to a broker or queue that answers at once (a Knative Broker) | no |
| `http` with `JUNCTION_PUSH_DELIVERY=direct` | a POST to a pod's `/v1/internal/wake`, which lasts as long as the advance | no |
| `lambda` | an async invoke of the advance function (`JUNCTION_PUSH_TARGET`) | with `JUNCTION_LAMBDA_TIMER_FUNCTION` |
| `cloud-tasks` | a task with a schedule time | yes |

The row goes once the sender has accepted the wake. A due wake to a sender
that answers at once, or any wake to one that holds delays, is sent from
the request that scheduled it. Anything else waits in the table:

- a delayed wake, until it is due;
- every wake under `direct` delivery, since a send there lasts as long as
  the work;
- a send that failed, retried with backoff and given up after ten
  attempts. The sweep finds that run again.

A delayed wake with a dedupe key is written once, however many pods
schedule it. Cloud Tasks and the Lambda timer are given the same key
(hashed into the task or execution name), so they too hold it once.

### Who sends what is waiting

Whatever is in the table is sent by a `WakeDispatcher`. Something has to
run it, and an install uses whichever of these it has:

- **The always-on dispatcher**, the `dispatcher` entrypoint. It sleeps until the next wake is due and is
  woken early by `LISTEN junction_wake` when one is added, so a delayed
  wake goes within milliseconds of its time. It needs a pod that keeps
  running: a Deployment with one replica, a Knative service with
  `min-scale: 1`. Several can run at once; wakes are taken `FOR UPDATE SKIP
  LOCKED`, each on a lease.
- **Requests on their way out.** A pod serving the API sends what has come
  due at the end of any request, at most once a second (on by default,
  `JUNCTION_DELIVER_ON_REQUESTS=off` to stop it). This only happens with a
  sender that answers at once, since the request waits for it. With
  traffic, that is precise enough without a dispatcher.
- **The sweep**, from `junction sweep` or `POST /v1/internal/sweep` on a
  cron, which also sends what is due. It is the floor: with nothing else
  running, a delayed wake goes at most one cron interval late.

With a sender that holds delays (Cloud Tasks, the Lambda timer) the table
only ever holds failed sends, and the sweep alone is enough.

### Holding a short wait

A run that backs off for a few seconds (a 429, a short retry) would
otherwise end its request, schedule a wake, and start again cold a moment
later. With `JUNCTION_HOLD_WAITS_MS` set, an advance whose run's next wake
is that close leases it, waits for it in the same request, and goes on,
as long as the deadline leaves an advance budget after it. It only applies to
wakes that wait in the outbox, so not to Cloud Tasks or the Lambda timer,
which have already taken theirs. A few seconds is a reasonable value; on a
platform billed by request duration, the hold is billed too.

### Telemetry on a pod that freezes

A function is frozen, or a Knative pod throttled, the moment it has
answered, so a span batch or a metric still in memory may never leave.

- `OTEL_FLUSH_ON_RESPONSE=on`: every response waits, for at most two
  seconds, for buffered spans (and pushed metrics) to be sent before it
  ends. It wraps `res.end`, so streamed responses are covered too.
  `/v1/health` never waits: a readiness probe would otherwise hold a cold
  start on the collector.
- `OTEL_METRICS_EXPORTER=otlp`: metrics go as OTLP to
  `OTEL_EXPORTER_OTLP_ENDPOINT` (`/v1/metrics`, or
  `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT`), every `OTEL_METRIC_EXPORT_INTERVAL`
  and on each flush. Cumulative, one series set per process, so a process
  that goes away leaves series that go stale. Meant for a collector
  beside the process, which makes the flush a local hop: the `lambda`
  image has one.
- `OTEL_METRICS_EXPORTER=pushgateway` with
  `OTEL_EXPORTER_PUSHGATEWAY_ENDPOINT`: metrics go to a Prometheus
  Pushgateway, grouped by instance, the same way, for a runtime with no
  collector beside it.

### Migrations

A pod given no entrypoints migrates and then serves
(`docs/deployment.md` has the detail). Every runtime here has more than
one pod, so name the service entrypoints for each pod and
run `--migrate` alone as a release step: a Kubernetes Job, an ECS one-off
task, a Cloud Run job, a CI step. Lambda has no one-off command, so run
it from CI or a container task before the functions are updated; the
`lambda` image target runs `http` alone by default.

## Kubernetes and ECS

Long-lived pods, so the existing schedulers fit. `rabbitmq` or `redis` for
more than one pod (`local` for one), `postgres` liveness (or `rabbitmq`
or `redis` behind a transaction-mode pooler), and every pod both serves and
works. See
`docs/deployment.md` for those.

Without a broker, `push` with direct delivery does the same job with
Postgres alone: one dispatcher Deployment sends each wake as an HTTP
request to the internal Service, and the Service spreads them.

```yaml
# Both deployments share this.
env:
  - { name: JUNCTION_SCHEDULER, value: push }
  - { name: JUNCTION_PUSH_SENDER, value: http }
  - { name: JUNCTION_PUSH_DELIVERY, value: direct }
  - { name: JUNCTION_PUSH_TARGET, value: http://junction-internal/v1/internal/wake }
  - { name: JUNCTION_INTERNAL_TOKEN, valueFrom: { secretKeyRef: { name: junction, key: internal-token } } }
  - { name: JUNCTION_REQUEST_DEADLINE_MS, value: "840000" }
---
# junction-api: args ["--http"], behind the ingress.
# junction-internal: args ["--internal"], a ClusterIP Service only, as many replicas as advances in flight need.
# junction-dispatcher: args ["--dispatcher"], one replica (two is fine, three is waste).
# junction-migrate: args ["--migrate"], a Job before each rollout.
```

The dispatcher holds a connection open for each advance in flight, up to
`JUNCTION_SCHEDULER_CONCURRENCY` (16). It does no work itself, so it is
small. The API does not deliver on its own requests here
(`JUNCTION_DELIVER_ON_REQUESTS` is ignored with `direct`: a direct send
lasts as long as the work) and leaves all sending to the dispatcher.

## Knative

Knative scales a service to zero and throttles it between requests, so
nothing can rely on a timer in a pod. A Broker queues wakes, a Trigger
delivers them to the internal service, and delayed ones wait in the outbox.

```yaml
apiVersion: eventing.knative.dev/v1
kind: Broker
metadata: { name: junction }
---
apiVersion: eventing.knative.dev/v1
kind: Trigger
metadata: { name: junction-wakes }
spec:
  broker: junction
  filter: { attributes: { source: junction } }
  subscriber:
    ref: { apiVersion: serving.knative.dev/v1, kind: Service, name: junction-internal }
    uri: /v1/internal/wake
  delivery:
    retry: 10
    backoffPolicy: exponential
    backoffDelay: PT1S
---
apiVersion: serving.knative.dev/v1
kind: Service
metadata: { name: junction-internal }
spec:
  template:
    metadata:
      annotations:
        autoscaling.knative.dev/min-scale: "0"
    spec:
      timeoutSeconds: 900
      containerConcurrency: 8
      containers:
        - image: junction-api:server
          args: ["--internal"]
          env:
            - { name: JUNCTION_SCHEDULER, value: push }
            - { name: JUNCTION_PUSH_SENDER, value: http }
            - { name: JUNCTION_PUSH_TARGET, value: http://broker-ingress.knative-eventing.svc.cluster.local/default/junction }
            - { name: JUNCTION_LIVENESS, value: lease }
            - { name: JUNCTION_REQUEST_DEADLINE_MS, value: "840000" }
            - { name: JUNCTION_HOLD_WAITS_MS, value: "5000" }
            - { name: OTEL_FLUSH_ON_RESPONSE, value: "on" }
            - { name: OTEL_METRICS_EXPORTER, value: pushgateway }
            - { name: OTEL_EXPORTER_PUSHGATEWAY_ENDPOINT, value: http://pushgateway.monitoring:9091 }
            # and JUNCTION_INTERNAL_TOKEN, DATABASE_URL, the vault and config
```

The API is a second Service, the same image with `args: ["--http"]` and
the same push settings, and migrations a Job with `args: ["--migrate"]`. A wake sent through the Broker reaches the Trigger
with its `ce-*` attributes and its body, and the token travels in the body
because the Broker does not pass other headers on.

For delayed wakes, choose one:

- **A dispatcher**: a third Service with `args: ["--dispatcher"]` and
  `min-scale: "1"`, `max-scale: "1"`, and CPU always allocated. Delays are
  then as precise as on Kubernetes.
- **Requests and a cron**: nothing extra. The API sends what has come due
  as traffic passes, and a Kubernetes CronJob (or a Knative `PingSource`
  to `/v1/internal/sweep`) catches the rest:

```yaml
apiVersion: sources.knative.dev/v1
kind: PingSource
metadata: { name: junction-sweep }
spec:
  schedule: "* * * * *"
  contentType: application/json
  data: '{"kind":"sweep","token":"<the internal token>"}'
  sink:
    ref: { apiVersion: serving.knative.dev/v1, kind: Service, name: junction-internal }
    uri: /v1/internal/wake
```

A once-a-minute cron makes a quiet deployment's delayed wakes up to a
minute late. Liveness is `lease`: a scaled-down pod cannot hold a lock,
so a dead advance's run is picked up when its lease runs out
(`JUNCTION_RUN_LEASE_MS`, `JUNCTION_FRAME_LEASE_MS`) and the sweep sees it.

## Cloud Run

Cloud Tasks takes a schedule time, so it holds delayed wakes itself and
nothing needs to run between requests.

```sh
gcloud tasks queues create junction --location=us-central1 \
  --max-attempts=10 --min-backoff=1s --max-backoff=60s

# The internal service: private, invoked with an OIDC token Cloud Tasks signs.
gcloud run deploy junction-internal --image=$IMAGE --no-allow-unauthenticated \
  --timeout=900 --concurrency=8 --args=--internal \
  --set-env-vars=JUNCTION_SCHEDULER=push,JUNCTION_PUSH_SENDER=cloud-tasks,\
JUNCTION_CLOUD_TASKS_QUEUE=projects/$P/locations/us-central1/queues/junction,\
JUNCTION_PUSH_TARGET=$INTERNAL_URL/v1/internal/wake,\
JUNCTION_CLOUD_TASKS_SERVICE_ACCOUNT=junction-wakes@$P.iam.gserviceaccount.com,\
JUNCTION_LIVENESS=lease,JUNCTION_REQUEST_DEADLINE_MS=840000,OTEL_FLUSH_ON_RESPONSE=on

# The API: the same image and push settings with --args=--http, public.
# Migrations, before each deploy.
gcloud run jobs deploy junction-migrate --image=$IMAGE --args=--migrate --set-env-vars=DATABASE_URL=…
gcloud run jobs execute junction-migrate --wait

# The sweep, every minute.
gcloud scheduler jobs create http junction-sweep --schedule="* * * * *" \
  --uri=$INTERNAL_URL/v1/internal/sweep --http-method=POST \
  --headers=content-type=application/json --message-body='{"token":"<the internal token>"}' \
  --oidc-service-account-email=junction-wakes@$P.iam.gserviceaccount.com
```

The services' own service account needs `cloudtasks.tasks.create` on the
queue and `iam.serviceAccounts.actAs` on `junction-wakes`, which needs
`run.invoker` on the internal service. The sender gets its access token from the
metadata server. Cloud Run allows requests up to an hour; a longer
`--timeout` with a matching `JUNCTION_REQUEST_DEADLINE_MS` means fewer
hand-backs for long runs.

A wake's task is named after its dedupe key, so scheduling it twice
creates one task (a 409, taken as success). Cloud Tasks keeps a name for
a while after the task has run, so a key is not reused straight away;
the harness's keys include the attempt or time, so they are not.

## AWS Lambda

Three functions:

- **junction-api**: the image's `lambda` target as it is (it runs `http`),
  behind a function URL with `RESPONSE_STREAM` invoke mode so server-sent
  events stream.
- **junction-advance**: the same image with `JUNCTION_ENTRYPOINTS=internal` and a
  15-minute timeout. Wakes reach it as async invokes; the Lambda Web
  Adapter passes a payload that is not an HTTP event to
  `AWS_LWA_PASS_THROUGH_PATH` (`/v1/internal/wake`) as a POST.
- **junction-timer**: `deploy/lambda/timer`, a small Node durable function
  that waits out a wake's delay at no cost and then invokes junction-advance.
  The sender starts one execution per wake, named after the wake's dedupe
  key, and Lambda refuses a second execution of a name.

The `lambda` image target already sets the adapter's pass-through path,
`JUNCTION_BACKEND=push` (the push scheduler, `lease` liveness),
`JUNCTION_PUSH_SENDER=lambda`, a 14-minute request deadline and
per-request telemetry flush to the OpenTelemetry Collector extension it
carries (`deploy/lambda/collector.yaml`). The server hands spans and
metrics to the collector on localhost before each response ends, and the
collector exports them after the response has gone, before Lambda freezes
the sandbox. So a slow backend costs billed time, not the caller's.
Both image functions also need:

```sh
JUNCTION_PUSH_TARGET=junction-advance:live   # the advance function
JUNCTION_LAMBDA_TIMER_FUNCTION=junction-timer:live
JUNCTION_INTERNAL_TOKEN=…            # from Secrets Manager at deploy time
DATABASE_URL=…                       # through RDS Proxy
DATABASE_POOL_MAX=2
JUNCTION_DEPLOYMENT_CONFIG=s3://…    # see deployment.md
JUNCTION_OTLP_UPSTREAM=https://…     # where the collector sends spans and metrics (OTLP/HTTP)
```

and the timer `JUNCTION_PUSH_TARGET`, the advance function. Permissions:
`lambda:InvokeFunction` on junction-advance (from the API, junction-advance
and the timer) and on the timer (from the API and junction-advance). Give the timer
durable execution with an execution timeout longer than the longest delay
a run can ask for. An agent's timer can be days, and the limit is a year.

The sweep is an EventBridge Scheduler schedule that invokes junction-advance
every minute with `{"kind":"sweep","token":"…"}` as its input. With the
timer function there, the outbox only holds failed sends, so that is all
the sweep has to do.

Without the timer function, delayed wakes wait in the outbox and go out
from API requests or the sweep, up to a minute late when the API is
quiet. That is a reasonable start, and the timer can be added later.

Each cold start loads the config, opens a pool and answers its health
check in about 850 ms; the image is about 90 MB compressed.

### With Redis

Wakes stay on the push scheduler and liveness on `lease`: a Redis stream
needs a pod reading it between requests, and a key refreshed on a
timer lapses while the sandbox is frozen. The rest can move to Redis
(ElastiCache or MemoryDB in the functions' VPC), which takes them off
Postgres, and off RDS Proxy, where `LISTEN` pins a connection:

```sh
REDIS_URL=rediss://…
REDIS_CLUSTER=on                # ElastiCache with cluster mode enabled, or Serverless
JUNCTION_EVENT_BUS=redis        # publishes are a PUBLISH, not a NOTIFY
JUNCTION_STATE_STORE=redis      # the limiter, fair queue and run pauses
JUNCTION_TOOL_TRANSPORT=redis    # only with tool workers that run somewhere long-lived, on serveRedis
```

None of this has been run on Lambda yet. A frozen sandbox's broadcast
listeners miss what is published while it is frozen, as they would on the
Postgres bus.

## How precise delays are

A retry's backoff, a timer interrupt or a rate-limit wait is a delayed
wake. Where it waits decides how late it can be:

| Delayed wakes wait in | Late by |
| --- | --- |
| an always-on dispatcher, RabbitMQ's TTL queues, `local` | milliseconds |
| Redis's delayed set | up to a quarter of a second |
| Cloud Tasks, the Lambda timer | about a second |
| requests passing through the API | until the next request after it is due, at least a second apart |
| the sweep alone | up to the cron interval |

A run already in a pod can also hold a short wait itself
(`JUNCTION_HOLD_WAITS_MS`), which is the most precise of all and needs no
second request.

# Deploying junction

A few things are decided at deploy time and nowhere else: the service key
callers present, where tenant secrets are kept, and, if you want it, a
config file that sets up the platform and any tenants it lists. Everything
else is a run, and runs come in over the API. Every environment variable,
with its default and the line that reads it, is in `environment.md`; this
page says which to set and why.

## The service key and tenants

Junction is meant to sit inside your cluster, behind the services that call
it. Every request but `GET /v1/health` carries one key,
`Authorization: Bearer $JUNCTION_API_KEY`. It is required: a pod without it,
or with one shorter than 32 characters, does not boot
(`openssl rand -hex 32` makes one). Whoever holds it can act for any tenant,
so it belongs to your backend, never to a browser.

A request about one tenant names it:

```http
POST /v1/runs
Authorization: Bearer …
Junction-Tenant: user-123
```

A tenant is your own label, as fine as one end user. Nothing creates it:
the first request that names one writes its row. A label is letters, digits,
`.`, `_` and `-`, starting with a letter or digit, up to 128 characters;
`platform`, `defaults`, `llm`, `tool` and `tool-queue` are taken, because
they already lead resource keys.

Which tenant a request is for is your service's to decide, from its own
login. From there junction keeps the request to that tenant: its runs,
conversations, credentials and limits, and nothing of another's. A stored
credential's secret never comes back out of the API, to anyone.

A few routes are about the install rather than one tenant, and take the
key with no `Junction-Tenant` (sending one is a 422, as is leaving it off a
tenant's route):

| route | what |
| --- | --- |
| `GET /v1/tenants`, `GET /v1/tenants/{id}` | the tenants requests have named, with `keyMode`, `managed` and `disabledAt` |
| `PUT /v1/tenants/{id}` | `{ keyMode?, disabled? }`, creating the tenant if need be; a `keyMode` of null goes back to `platform.keyMode`; a disabled tenant's requests are refused |
| `PUT`, `DELETE /v1/policies` | a tenant's rate-limit policies, under its `Junction-Tenant` like every tenant route (see "Rate limits") |
| `/v1/tenants/{id}/pause`, `…/resume`, `…/cancel` | the operator's stop switch for all of a tenant's runs |

`POST /v1/tool-calls/lease` takes either: without `Junction-Tenant` it
leases every tenant's calls, each naming its tenant, and the worker
resolves each with that tenant in the header (`docs/tool-workers.md`).

A tenant's key mode is its own, or `platform.keyMode` from the deployment
config (`byok_preferred` when left out), so changing the default reaches
every tenant that never chose one.

Each pod holds the tenants it has seen rather than reading the row on every
request. A change to one, by `PUT /v1/tenants/{id}` or an apply, signals
every pod over the event bus to drop it, so it takes effect at once; a pod
that missed the signal reads the row again within 30 seconds.

### Rotating the key

`JUNCTION_API_KEY_NEXT` is accepted alongside the key. Roll out the new key
there, move your callers to it, then make it `JUNCTION_API_KEY` and unset
`JUNCTION_API_KEY_NEXT`. Both are compared in constant time, with no
database read.

### On Kubernetes

Give junction a ClusterIP Service and no Ingress, and a NetworkPolicy that
lets in only the pods of the services that call it (and whatever scrapes the
metrics port):

```yaml
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: { name: junction-api }
spec:
  podSelector: { matchLabels: { app: junction-api } }
  policyTypes: [Ingress]
  ingress:
    - from: [{ podSelector: { matchLabels: { app: shop-backend } } }]
      ports: [{ port: 3002 }]
```

The key is then a second lock, not the only one.

## The vault

Tenants' own credentials (BYOK) never sit in the database in the clear.
`JUNCTION_VAULT` picks where they go:

| `JUNCTION_VAULT` | what it does | needs |
| --- | --- | --- |
| `postgres` | AES-256-GCM in the `secret` table under a master key from the environment | `JUNCTION_VAULT_KEY`: 32 bytes, base64 (`openssl rand -base64 32`) |
| `kms` | the same table, each secret under its own data key from AWS KMS; only the wrapped data key is stored | `JUNCTION_KMS_KEY_ID` (id, ARN or alias), and AWS credentials with `kms:GenerateDataKey` and `kms:Decrypt` on it |
| `memory` | forgets everything on restart | nothing; refused when `NODE_ENV=production` |

Each secret is sealed with its own name as authenticated data (and, with KMS,
as the encryption context), so a ciphertext copied onto another tenant's
row does not open. KMS data keys are cached unwrapped for five minutes,
so a model call is not a KMS call.

Every row records which cipher sealed it. To move from `postgres` to `kms`,
set `JUNCTION_VAULT=kms` and keep `JUNCTION_VAULT_KEY`: old rows still open
with the local key, and each is sealed under KMS the next time it is
written (with a deployment config, that is the next apply that changes it).
To rotate the local key, set the new one and move the old one to
`JUNCTION_VAULT_KEY_PREVIOUS`.

The platform's credentials in the environment (`ANTHROPIC_API_KEY` and the
rest) are not in the vault. They are this install's own, read from the
environment.

### Keys fetched from your own API

A credential can say where to ask for its key instead of holding one:
`from: <lookup>` in place of `apiKey`, naming an endpoint under
`platform.credentialLookups`. When a call needs the key, junction POSTs a
signed request to that endpoint, keeps the answer in memory for as long as
it says, and writes it nowhere. Use it when the keys already live with the
callers, in their own database; use a stored key when junction is the
gateway that holds them. The two mix: any credential, the platform's or a
tenant's, is one or the other.

```yaml
platform:
  credentialLookups:
    app: { kind: callback, url: "https://app.internal/junction/credentials", secret: "${aws-sm:junction/credential-lookup}" }
  credentials:
    openai: { from: app }                            # every tenant's key, asked of the app
    anthropic: { apiKey: "${env:ANTHROPIC_KEY}" }    # ours, stored
```

The request, the answers and a caller's endpoint are in
[`docs/credential-callback.md`](credential-callback.md).

## The deployment config

Without one, every tenant is configured over the API: the operator sets
rate limits and key modes (`PUT /v1/policies` under the tenant's header,
`PUT /v1/tenants/{id}`), and requests for a tenant write its credentials, model
deployments and compaction policies. See "Rate limits" below.

With `JUNCTION_DEPLOYMENT_CONFIG` set, a file declares the platform's side:
which supported models it offers, its model deployments of them and the aliases
(`docs/models.md`), the platform's credentials and policies, the default key
mode, and the plugins (`docs/plugins.md`). A tenant listed under `tenants:`
is managed: the file owns its key mode, policies, credentials, model
deployments and compaction policies, and API writes to them answer 403
(`managed: true` on `GET /v1/tenants/{id}`). Every tenant it does not list
stays the API's, as above, so a file can set up a few large customers while
per-user tenants come and go on their own. Reads always work. The file is
applied while the service starts, before it listens.
`deploy/junction.example.yaml` has every field.

```yaml
version: 1
platform:
  keyMode: byok_preferred
  policies:
    - { pattern: "llm::anthropic::*::api-call", capacity: 4000, refillAmount: 60, refillPeriodMs: 1000 }
  defaultPolicies:
    - { pattern: "llm::*::*::output-tokens", capacity: 400000, refillAmount: 8000, refillPeriodMs: 60000 }
    - { pattern: "github:api", capacity: 5, refillAmount: 1, refillPeriodMs: 1000 }
  credentials:
    azure-eu: { provider: azure, apiKey: "${aws-sm:junction/platform#azure-eu}", azureResource: platform-eu }
  offeredModels: [claude-opus-5-5, claude-sonnet-5-5, claude-haiku-5-5, gpt-5, jev]
  deployments:
    gpt-5-eu: { model: gpt-5, provider: azure, externalModelId: gpt5-prod, credential: azure-eu }
  aliases:
    claude-opus-5: claude-opus-5-5
tenants:
  - id: acme
    keyMode: byok_only
    policies:
      - { pattern: "customer:*", capacity: 20, refillAmount: 2, refillPeriodMs: 1000 }
    credentials:
      anthropic: { apiKey: "${aws-sm:junction/acme#anthropic}" }
    deployments:
      jev-pinned: { model: jev, externalModelId: jev-1.13.0 }
    compactionPolicies:
      default: { strategy: summarize, keepRecent: 12 }
```

Credentials are by name: one named after its provider is the default for
that provider, and any other name says its `provider` and is chosen by a
model deployment's `credential`. `platform.deployments` with `platform.credentials`
is how an operator runs supported models somewhere of its own, such as its
Azure resources, for every tenant. Only supported models can be offered or
deployed; `docs/models.md` has the fields.

### What an apply does

- A listed tenant is the one requests name with the same `id`, created if
  none has yet. Its `keyMode` (left out: `platform.keyMode`) and `disabled`
  are set as the file says.
- Whatever a listed tenant has that the file does not list is removed:
  policies, credentials, model deployments and compaction policies.
- A tenant the file listed before and no longer does is released, not
  disabled: what the file gave it is removed, its key mode goes back to the
  default, and from then on it is configured over the API. Its runs and
  history stay. Tenants the file never listed are not touched.
- `platform.policies` replace every `platform::` policy,
  `platform.defaultPolicies` every `defaults::` policy, the defaults for
  every tenant (the built-in ones when it is left out), and
  `platform.credentials` and `platform.deployments` the platform's own.
- `platform.queues` and `tenants[].queues` set each tool queue's
  `maxConcurrency` (docs/tool-workers.md), written as concurrency policies
  beside the owner's other policies.
  `platform.offeredModels` and `aliases` take effect as the service starts.
- It all happens in one transaction under an advisory lock, so pods booting
  together apply it once, and a failure leaves the previous state whole.
- A config that does not load, resolve or validate stops the boot.
- It is skipped when its hash matches the last one applied, so a restart or
  a cold start with the same config is one read. The hash covers the
  resolved secrets, so rotating a credential in Secrets Manager and restarting
  applies it. Only the sha256 is stored.

### Rate limits

A tenant's model calls (`llm::<provider>::<model>::<meter>`), every tool
call (`tool::<name>::invocation`, one per call, held until its result comes
back) and the keys its definitions declare (`github:api`, `customer:acme`)
are limited by policies in three layers, the `layer` a policy reads back
with: `platform`, `defaults` and `tenant`. Two of them govern a tenant's
own keys:

- **Defaults for every tenant**, from `platform.defaultPolicies`, stored
  under `defaults::`. Each
  tenant has its own bucket under them: a default of 5 calls a second on
  `github:api` is 5 for each tenant, not 5 shared. Leave the field out and
  junction's built-in defaults apply, a conservative cap on model calls and
  a catch-all.
- **A tenant's own**, set by the operator while the service runs, before or
  after any request names the tenant, or under `tenants[].policies` for a
  tenant the file lists:

  ```
  PUT /v1/policies
  Junction-Tenant: acme
  { "pattern": "llm::bedrock::*::input-tokens", "capacity": 5000000, "refillAmount": 50000, "refillPeriodMs": 60000 }
  ```

For each key the most specific matching pattern wins, and on an equally
specific pattern the tenant's own beats the default. So a tenant on its own
Bedrock account gets room above the defaults with a policy for its
`llm::bedrock::…` keys, and a tool limit the file sets for everyone is
overridden for one tenant by writing the same pattern for it. A broad
policy for one tenant (`*`) does not undo a more specific default.

A policy can also cap how many run at once rather than how many per
second: `returnsOnRelease: true` with `refillAmount: 0`, and `capacity` is
the number of slots. "At most 5 GitHub calls in flight for this tenant":

```yaml
tenants:
  - id: acme
    policies:
      - { pattern: "github:api", capacity: 5, refillAmount: 0, refillPeriodMs: 1000, returnsOnRelease: true }
```

or the same body to `PUT /v1/policies` under the tenant's header, or under
`platform.defaultPolicies` for every tenant. `refillPeriodMs` is required
but unused. A step takes a slot when it starts and gives it back when it
settles, whatever it used; a tool call keeps its slot until its result
arrives, so a tool the caller runs holds it the whole time. One waiting on
an approval holds nothing: it takes its slot once approved. A step that finds no slot free waits, and the drain lets the
next one in when a slot comes back, fairly across tenants. A slot held by
a pod that died comes back when the pod is reaped, or when its
reservation lease (`JUNCTION_RESERVATION_LEASE_MS`) runs out.

A policy is one or the other. "5 at once and 100 a minute" needs two
keys claimed by the same step, which nothing does for you yet.

`platform.policies`, the platform layer, are different: they are on `platform::` keys, capacity
every tenant draws on together whenever the platform's own credentials pay.

A request for a tenant reads its policies and the defaults
(`GET /v1/policies`) and can ask which one a key resolves to
(`GET /v1/policies/resolve?key=…`). Writing them is `PUT` and `DELETE` on
the same `/v1/policies`, or the file.

### Where the file comes from

`JUNCTION_DEPLOYMENT_CONFIG` is one of:

| value | read from |
| --- | --- |
| `/etc/junction/junction.yaml`, `./junction.yaml`, `file:…` | a file |
| `s3://bucket/key` | an S3 object |
| `ssm:/junction/config` | an SSM parameter; a SecureString is decrypted |
| `aws-sm:junction/config` | a Secrets Manager secret holding the whole file |
| anything else | the YAML or JSON itself |

and inside it, any string may contain references, resolved before it is
validated:

| reference | replaced with |
| --- | --- |
| `${env:NAME}` | an environment variable |
| `${ssm:/name}` | an SSM parameter, decrypted |
| `${aws-sm:name}` / `${aws-sm:name#field}` | a Secrets Manager secret, or one field of a JSON secret |

So the file itself can be a ConfigMap or an S3 object with nothing secret in
it. AWS sources use the standard AWS environment for region and credentials,
and the SDK is loaded only when a config names one.

`junction config check <source>` loads and validates without applying.
With `--no-secrets` it leaves references unresolved, for a CI job that
cannot reach them.

## Running more than one pod

A pod is one running API instance. A run's state is in Postgres, so any pod can advance any run. What a
deployment chooses is how a pod is told to (the scheduler) and how the
others notice a pod has gone (liveness).

`JUNCTION_BACKEND` sets the transports together, and each one set on its
own wins over it:

| `JUNCTION_BACKEND` | scheduler | liveness | event bus | tool dispatch | state store (limits, fair queue, pauses) |
| --- | --- | --- | --- | --- | --- |
| `postgres` (default) | `local` | `postgres` | `postgres` | `pull` | `postgres` |
| `redis` | `redis` | `redis` | `redis` | `redis` | `redis` |
| `rabbitmq` | `rabbitmq` | `rabbitmq` | `rabbitmq` | `rabbitmq` | `postgres` |
| `push` | `push` | `lease` | `postgres` | `pull` | `postgres` |
| `postgres-pooled` | `push` | `heartbeat` | `postgres-poll` | `pull` | `postgres` |

`postgres-pooled` also sets `DATABASE_POOLER=transaction`: any number of
pods on Postgres alone, through a transaction-mode pooler such as RDS
Proxy or PgBouncer. Wakes go the way `docs/runtimes.md` describes for
Kubernetes without a broker, from the outbox to the internal Service by a
dispatcher, so it needs that section's `JUNCTION_PUSH_*` and
`JUNCTION_INTERNAL_TOKEN`. Nothing holds a session; see "Behind RDS Proxy" below.

The boot log prints what each resolved to (`Backend: scheduler=redis …`),
and warns about a combination that boots but will not work: `postgres`
liveness or event bus, or `DATABASE_POOLER=none`, through what looks like
a transaction-mode pooler (the warning names `postgres-pooled` as the
fix), or the `memory` bus in production.

| `JUNCTION_SCHEDULER` | Wakes travel as | For |
| --- | --- | --- |
| `local` (default) | timers in the pod | one pod |
| `rabbitmq` | persistent messages on `<prefix>.harness.wake`, acked when the advance returns | any number of pods, with RabbitMQ |
| `redis` | entries on a Redis Stream per priority, read by one consumer group, acked when the advance returns | any number of pods, with Redis |
| `push` | HTTP requests to `/v1/internal/wake`, through a broker, Cloud Tasks, Lambda or straight to a pod, from a Postgres outbox | Knative, Cloud Run, Lambda, or pods with no broker; see `docs/runtimes.md` |

Delayed wakes on RabbitMQ wait in a set of TTL queues
(`<prefix>.harness.delay.<ms>`), so no broker plugin is needed, and one
scheduled twice under the same key, by any pods, is sent once (the
`wake_dedupe` table). A wake a pod never acked, because it died
mid-advance, goes to another pod as soon as its connection closes.

On Redis, delayed wakes wait in a sorted set scored by when they are due,
and every pod moves what has come due onto the streams with one script, so
each is moved once. Redis does not hand a dead consumer's entries on by
itself: a pod renews the wakes it holds, and the others take any left
unrenewed for 30 seconds. The reaper has usually woken those runs already.

With `local`, `rabbitmq` and `redis` every pod runs the sweeper's
timer, and the one holding the sweep lease (`sweep_lease`) does the
sweeping.

| `JUNCTION_LIVENESS` | Alive means | A death is noticed |
| --- | --- | --- |
| `postgres` (default) | a session advisory lock held on a connection of the pod's own | at the next check, every 2s (`JUNCTION_LIVENESS_CHECK_MS`) |
| `rabbitmq` | an exclusive queue `<prefix>.pod.<id>`, gone with its connection | at once with the `rabbitmq_event_exchange` plugin, else at the next check |
| `redis` | a key `<prefix>:{pod}:<id>` holding the pod's token, refreshed well inside its 6s TTL | when the key expires, then at the next check: within about 8s |
| `heartbeat` | a `pod_heartbeat` row holding the pod's token, beaten every 2s on any pooled connection | when the row is 8s stale (`JUNCTION_LIVENESS_TTL_MS`), then at the next check: within about 10s |
| `lease` | the run and frame leases | when they run out and the sweeper looks, a minute or two |

Each pod registers in the `pod` table with how it proves it is alive,
and checks the others. When one has gone, the pod that notices reaps it:
each step it was running becomes a retry due now and gives back what it
reserved from the rate limiter, its run leases are dropped, and its runs
are woken. Every write a step makes is fenced on its attempt and pod, so
a pod that was only cut off, and carries on, cannot overwrite the retry.
The leases and the sweeper stay underneath the other three, for a pod that
is alive but stuck.

`postgres` needs its connection to reach Postgres itself: through a
transaction-mode pooler such as PgBouncer the session, and so the lock, is
not the pod's. Use `heartbeat`, `rabbitmq`, `redis` or `lease` there. A pod that loses
its own liveness connection hands its steps over at once and registers
again when it reconnects.

`heartbeat` takes a stale pod as gone with one conditional UPDATE that
clears its token, so of the pods checking at once exactly one reaps it. A
pod that was only stalled finds its token gone at its next beat, hands its
steps over, and proves itself again. Times are the database's clock.

### Postgres and Redis alone

`JUNCTION_BACKEND=redis` with `REDIS_URL` is an install of any number of
pods with no broker. Tool calls go to tool workers on `serveRedis`; set
`JUNCTION_TOOL_TRANSPORT=pull` instead for tool workers that lease from the API,
which need nothing else.
None of it holds a session to Postgres, so it also runs behind a
transaction-mode pooler. Redis wants AOF and `maxmemory-policy noeviction`,
as the state store already does: an evicted key is a lost wake or a
liveness key gone early.

Every key is `<prefix>:<area>:<thing>[:<id>]`, the prefix being
`REDIS_PREFIX` (`junction`), and `apps/api/src/redis-keys.ts` names them all:

| area | keys |
|---|---|
| `sched` | `{sched}:delayed`, `{sched}:wake:<priority>` |
| `bus` | `{bus}:groups`, `{bus}:group:<name>`, `{bus}:backoff:<name>`, `{bus}:retry:<name>`, `{bus}:dead:<name>`; channels `bus:event:<type>`, `bus:signal:<type>`, `bus:pod:<id>` |
| `pod` | `{pod}:<id>` |
| `tools` | `{tools}:<queue>` |
| `pause` | `{pause}:tenant:<id>`, `{pause}:tenants` |
| `rq` | `{state}:rq:key:<key>`, `{state}:rq:count:<key>`, `{state}:rq:waiter:<id>`, … (the fair queue) |
| `rl` | `{state}:rl:bucket:<key>`, `{state}:rl:pace:<key>`, `{state}:rl:reservation:<id>`, `{state}:rl:lease` |

Braces are a hash tag: every key in an area shares a slot, so one script,
`MULTI` or blocking read can touch them together on a cluster. The fair
queue and the limiter share `{state}`, since a take reads the queue's
counts.

#### On a Redis Cluster

`REDIS_CLUSTER=on` makes the process's one client a cluster client, with
`REDIS_URL` any node of the cluster (`rediss://` for TLS). That is what
ElastiCache with cluster mode enabled and ElastiCache Serverless need; with
cluster mode disabled, leave it off and point `REDIS_URL` at the primary
endpoint. Tool workers pass `serveRedis` a `Cluster` too.

Each area is one slot, so a cluster puts areas on different shards but
never spreads one area: the limiter and fair queue all sit on `{state}`'s
shard. The state store's scripts make keys from the prefix as they run and
name `{state}:slot` as their only key, which is what routes them; Redis
accepts undeclared keys on the script's own slot, but documents it as
unsupported. `docker compose --profile redis-cluster up` runs a three-shard
cluster for the Redis suites (`TEST_REDIS_URL=redis://127.0.0.1:7001
TEST_REDIS_CLUSTER=on`).

### Behind RDS Proxy

`JUNCTION_BACKEND=postgres-pooled` is for any number of pods on Aurora
PostgreSQL or RDS through RDS Proxy, with no Redis or RabbitMQ. It sends
nothing on AWS's list of what pins a connection: no startup options, no
named statements, no LISTEN, no session locks, no SET. It has been run
through PgBouncer, not yet through a real proxy; `docs/rds-proxy.md` has
what pins, what replaced each, what it costs, and how to check a proxy.
In short:

```sh
JUNCTION_BACKEND=postgres-pooled
JUNCTION_PUSH_DELIVERY=direct
JUNCTION_PUSH_TARGET=http://junction-internal/v1/internal/wake
JUNCTION_INTERNAL_TOKEN=…
DATABASE_URL=postgres://junction:…@junction.proxy-….rds.amazonaws.com:5432/junction
DATABASE_MIGRATION_URL=postgres://junction_owner:…@cluster.cluster-….rds.amazonaws.com:5432/junction
```

with the API, internal and dispatcher Deployments of `docs/runtimes.md`'s
"Kubernetes without a broker".

and, once, on the database, as its owner:

```sql
ALTER ROLE junction IN DATABASE junction SET synchronous_commit = off;
```

### Deploys

On SIGTERM a pod stops taking wakes, lets its running steps finish for up
to `JUNCTION_SHUTDOWN_GRACE_MS` (20s), hands over the ones still running as
retries for other pods, releases its runs, and deregisters. Set the grace
below the pod's termination grace period. A rolling deploy then costs a
long step at most one retry, and a crash costs it the same plus the
seconds it takes to notice.

A deploy runs old and new code side by side, and a run can move between
them, so a schema change has to work with both: add a column in one
release and stop using the old one, drop it in the next.

### Entrypoints

One image, and each pod says what it runs. The server
(`bun dist/main.js`, the image's ENTRYPOINT) takes entrypoints as
`--<name>` or `-e <name>`, or as `JUNCTION_ENTRYPOINTS=a,b` when the
command line names none:

| Entrypoint | Kind | Runs |
| --- | --- | --- |
| `migrate` | job | the migrations, first |
| `sweep` | job | one sweep, and sends the wakes that are due |
| `http` | service | the whole API |
| `internal` | service | `/v1/health` and `/v1/internal/*` only, unless `http` is there too |
| `dispatcher` | service | the push scheduler's always-on wake dispatcher |

Jobs run first, lowest priority first, and the pod exits after them
when no service was asked for. The services share one app, which has
the roles of every service asked for (each named after its entrypoint): `--http --dispatcher` is one pod serving the API and dispatching
wakes. Every pod advances runs whatever it runs; `internal` is for one
that does only that. With nothing asked for, a pod runs `migrate` and
`http`, so a single server or a dev machine needs no other step.

They live in `apps/api/src/boot/entrypoints/`, one class each with
`@Entrypoint`. A new one is a file there and an import in
`src/boot/entrypoints.ts`.

### Migrations

The `migrate` entrypoint is Drizzle's migrator: it applies the migrations
in `apps/api/drizzle/meta/_journal.json` that the database has not had,
in order, once each, and records them in `drizzle.__drizzle_migrations`. A
restart with nothing new costs a query or two. Everything pending goes in
one transaction. Pods migrating together take an advisory lock: one
applies, the rest wait and find nothing to do. A migration that fails
fails the pod, before anything serves.

Each statement runs under a 5s `lock_timeout`. A migration that cannot get
a table's lock (a long transaction holding it) is rolled back and tried
again, five attempts in all, rather than waiting in front of the queries
live traffic is making on that table.

With more than one pod, give migrations a step of their own, so a bad
migration fails the release instead of crash-looping every pod, and new
pods start against a schema that is already there. The pods run `--http`
(or `--internal`, …) and a release job runs `--migrate` alone:

```yaml
# a Job run before the rollout: a Helm pre-upgrade hook, an Argo CD PreSync hook
containers:
  - name: migrate
    image: junction-api
    args: ["--migrate"]
```

On ECS that is a one-off task with the same command; elsewhere a CI step.
By hand, `junction migrate` does the same, with `--database-url`.

Migrations read `DATABASE_MIGRATION_URL`, and `DATABASE_URL` when it is
unset. They need a connection that is a session: the advisory lock that
serialises pods is a session lock, and `lock_timeout` is a `SET`. Behind
RDS Proxy, point `DATABASE_MIGRATION_URL` at the cluster's writer endpoint,
past the proxy. Through RDS Proxy a migration still works, its connection
pinned for its length; through PgBouncer in transaction mode the lock
would not keep two migrators apart.

Migrations are written by hand. For a new one, in `apps/api`:

1. Change the Drizzle table in its context's `schema.ts`.
2. Write the SQL as `drizzle/<UTC timestamp>_<name>.sql`, e.g.
   `20261101120000_run_labels.sql`, with `--> statement-breakpoint`
   between statements.
3. Add its entry to the end of `drizzle/meta/_journal.json`: the next
   `idx`, the file name without `.sql` as `tag`, and as `when` the time in
   milliseconds, later than every entry before it. The migrator applies
   only the entries whose `when` is after the newest one a database has.
4. Run `test/integration/schema-drift.test.ts`. It applies every migration
   to an empty database and fails if the tables, columns, types,
   nullability, defaults or primary keys differ from the Drizzle tables.

A migration is never edited once it has been applied anywhere: a database
records each by its hash, and refuses one it no longer recognises.

Everything before 2026-10-20 is squashed into one migration, `…_init`:
the schema, then the few things the Drizzle schema does not say (an
unlogged table, check constraints, autovacuum settings). A database
migrated before the squash is refused, not upgraded: make it again from
empty.

Locally, `bun run db:up` and `bun run db:migrate` run the same migrator
against the development and test databases.

## Kubernetes

The config as a ConfigMap mounted as a file, and its secrets from a Secret
as environment variables:

```yaml
env:
  - { name: JUNCTION_DEPLOYMENT_CONFIG, value: /etc/junction/junction.yaml }
  - { name: JUNCTION_VAULT, value: kms }
  - { name: JUNCTION_KMS_KEY_ID, value: alias/junction }
envFrom:
  - secretRef: { name: junction-tenant-secrets }   # ACME_ANTHROPIC_KEY, … for the file's ${env:…} references
volumeMounts:
  - { name: config, mountPath: /etc/junction }
volumes:
  - name: config
    configMap: { name: junction-config }
```

A changed ConfigMap is applied when the pods restart (a rollout). Mounted
ConfigMaps update in place without one, but junction reads the config only
at boot.

## AWS Lambda

The config has no file system to come from on Lambda, so point it at AWS:
`JUNCTION_DEPLOYMENT_CONFIG=s3://…`, or `ssm:…`, or `aws-sm:…` when the
whole file is secret. Lambda's environment is capped at 4 KB, which rules
out inline YAML for anything but a tiny config, and a file in the
deployment package means redeploying code to change a tenant. Give the
function's role read access to the source and to whatever its references
name, and `kms:Decrypt` (and `GenerateDataKey`) on the vault key.

Each cold start loads the config and compares hashes, which costs one S3
or SSM read and one query when nothing changed. Concurrent cold starts
apply a changed config once, under the advisory lock.

The functions, the push scheduler that wakes them, the durable timer
for delays and the sweep schedule are in `docs/runtimes.md`. In short:
the API and the advance function run from the image's `lambda` target (the Lambda Web
Adapter, response streaming, `JUNCTION_BACKEND=push` for the push scheduler
and `lease` liveness, the `lambda` sender, telemetry flushed before each
response), and
`advance` stops starting steps two minutes before the invocation's
deadline and hands the run on.

Still to watch on Lambda:

- **Streaming.** Server-sent events end at the 15-minute limit. A chat
  reconnects through `GET /v1/vercel/chat/{chatId}/stream` and a run's
  stream with `Last-Event-ID`.
- **Postgres.** Many concurrent functions each opening a pool wants RDS
  Proxy and a small `DATABASE_POOL_MAX`.
- **Packaging.** The image is about 90 MB compressed and 393 MB unpacked:
  the Bun binary is 92 MB and the production `node_modules` 193 MB. That
  is well inside Lambda's 10 GB for an image, and too much for a zip,
  whose 250 MB unzipped limit counts the Bun layer too, so on Lambda it is
  an image. It answers its health check about 850 ms after starting, a
  guide to a cold start.
- **None of it has run on Lambda yet.**

## Amazon Bedrock

To serve the Claude models from your own AWS account, give junction's
role (task role, IRSA or Lambda role) `bedrock:InvokeModel` and
`bedrock:InvokeModelWithResponseStream` on the models or inference
profiles you use, then either set `BEDROCK_REGION` or add a platform
credential `bedrock: { aws: { region } }`, and point models at it with
`platform.deployments` (see `deploy/junction.example.yaml`). Neither
needs a key.

For a tenant to pay through its own account, it creates a role that trusts
junction's role, ideally with an `sts:ExternalId` condition, and allows
the same Bedrock actions. Junction's role then needs `sts:AssumeRole` on
that role. The tenant registers it as a Bedrock credential with `roleArn`
and `externalId` (`docs/models.md`), either over the API or under its
`credentials:` in this file.

A container platform (ECS, Kubernetes) has none of these problems, and is
the better fit for the API itself.

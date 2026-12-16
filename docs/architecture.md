# Architecture

How Junction sits beside an application, the words the docs use, and the
three mechanisms most of the product is built from: interrupts, the turn
context and the limiter.

## How it fits together

Junction is a component, not the product. It is built to sit behind an
application's own API, on Kubernetes or a serverless runtime (Knative,
Cloud Run, Lambda), and to be driven by that application rather than by its
users. A browser can talk to it directly, but the design assumes a service
in front of it: Junction is the only part that holds runs, and the
application around it keeps its own users, chats and permissions, runs the
tools, and follows a run's events to project them into its own store.

![Junction beside an application service: the app API starts runs and resolves approvals, a run follower streams events into the app database and pushes deltas to the browser, tool workers take tool calls and post results back](images/services-and-stores.png)

The diagram below follows one chat message from the caller and back, end
to end. The app service starts an agent run under its user; Junction hands
the tool call out and a worker runs it; an approval goes through the app's
own permission check before it reaches Junction; and when the page
reloads, the chat is read from the app's database, never from Junction.

![A user message through the app service into Junction, a tool call handed to a worker and resolved, an approval through the app's permission check, and the end event](images/chat-with-app-service.png)

Three things in that picture are worth holding onto:

- Junction saw the message only as a run.
- The tool ran in the application's worker.
- The application's own store is what the user reads back.

Runs nest. A workflow's `llm` node is a child agent run; a tool that is a
workflow starts a child workflow under it; each level is a `sub_run`
interrupt the parent waits on, and a tool call two levels down reaches the
caller as an interrupt event carrying the root's id.

![A workflow whose llm node starts a child agent, whose tool call starts a sub-workflow, each level waiting on a sub_run interrupt and the caller resolving tool calls from any depth](images/workflow-agent-subworkflow.png)

A tool call on a queue goes to a worker by push, over RabbitMQ or a Redis
stream. The interrupt row is written first, on a lease; the publish happens
after commit, so a message that never arrives is resent by the sweeper
when the lease lapses, a worker that dies holding a call has it redelivered
to another, and the first result wins whichever path brought it.

![A tool call opened on a lease, published to RabbitMQ or Redis after commit, taken by a worker that renews the lease while it runs and resolves it; redelivery when the worker dies and a resend when the message never arrives](images/push-workers.png)

`docs/diagrams.md` has more.

## Concepts

The words the rest of this document and the docs use, roughly what each
means, and where it is explained properly.

| concept | what it is | more |
| --- | --- | --- |
| **Process** | The thing a run executes: an agent, a workflow or a tool, as a definition the caller sends with the run. Junction stores none of its own. | `docs/harness.md` |
| **Run** | One execution of a process. It has a status (`queued`, `running`, `waiting`, `completed`, `failed`, `cancelled`), and when processes nest, a run tree with one root. | `docs/harness.md` |
| **Frame** | One durable step of a run, a model call, a tool dispatch, a workflow node, written when it starts and when it ends under a key that is the same every time it is planned. The checkpoint. | `docs/harness.md` |
| **Orchestrator** | What decides the next step from the frames and interrupts recorded so far. A workflow's is its definition; an agent's is the model. The harness runs both the same way. | "Interrupts", below |
| **Interrupt** | A row for anything a run waits on: a tool call, an approval, a sub-run, a person's answer, capacity, a timer, an event, a group. Opened by the run, resolved from outside through one endpoint. | "Interrupts", below; `docs/harness.md` |
| **Agent** | A model in a loop over tools, up to a turn limit, with an optional output schema. A sub-agent is an agent started by a tool and waited on as a child run. | `docs/features.md`, `packages/sdk/README.md` |
| **Workflow** | Blocks of typed nodes (`llm`, `tool`, `branch`, `map`, `wait_event`, `collect`, …) wired by CEL references and validated before they run. A workflow can run inside an agent and an agent inside a workflow. | `docs/workflows.md` |
| **Tool** | Something a model or a workflow node can call. `direct` tools are run by the caller, by hand or by workers on a named queue; `agent` and `workflow` tools start a child run. Junction runs none of them. | `docs/tool-workers.md` |
| **Worker** | The caller's process that takes queued tool calls, by pull or pushed over RabbitMQ, Redis or Lambda, runs them under a lease, and posts the result. | `docs/tool-workers.md` |
| **Approval** | An interrupt in front of a tool call that a person or the application answers before the call may go. The call claims no capacity until then. | "Rate limiting and resources", below |
| **Resource** | A named key a step claims before it runs, with an estimate of its use: model-call keys and tool-call keys Junction derives, and `namespace:value` keys the caller declares. | "Rate limiting and resources", below; `docs/metering.md` |
| **Policy** | A pattern over resource keys and a budget: a rate (GCRA) or a concurrency cap (a semaphore). Set per tenant, as a default for every tenant, or on the platform's shared keys. | "Rate limiting and resources", below; `docs/deployment.md` |
| **Tenant** | A label named on every request, created on first use. Keys, policies, credentials, pauses and usage are per tenant; capacity the platform shares is metered fairly between them. | `docs/deployment.md` |
| **Conversation** | A transcript that successive agent runs share. A message sent while a run goes can wait for the next run, be steered into the current one, or replace it. | `docs/harness.md` |
| **Turn context** | What a turn is sent beside the stored transcript and never stores: facts, the time, a schema, a skill's instructions and tools. Fixed on the definition, or fetched from the application before each turn. | "Context", below; `docs/context-callback.md` |
| **Run group** and **collection** | Batch constructs: a group gathers runs started apart so they can be cancelled, paused or waited on as one; a collection gathers items and flushes them into a run on a count or a cron. | `docs/workflows.md`, `docs/features.md` |
| **Scheduler, liveness, event bus, state store** | The plumbing around the rows: how a pod hears a run is due, how pods notice one has died, how events reach followers, and where the limiter's buckets live. Each is an adapter on Postgres, Redis or RabbitMQ. | "Operating modes" in `docs/operating.md`; `docs/deployment.md` |
| **Sweeper** | The background pass that repairs what the plumbing lost: a wake that never arrived, a lease that lapsed, a timer that is due. On the fast path it finds nothing. | `docs/harness.md` |
| **Plugin** | Behaviour a run opts into by name: model failover, routing, structured output, a context callback, a model-call cache. Defined by the deployment. | `docs/plugins.md` |
| **Deployment config** | One file, from disk or a secrets store, that can own every tenant, key, policy, credential and model deployment. What it owns, the API refuses to change. | `docs/deployment.md` |

## Components

Three things get deployed, all from one image. A container says which it
is with an entrypoint flag (`--http`, `--sweep`, `--dispatcher`), and a
container can be more than one at once: with no flag it runs the
migrations and then the API, which is all a single server needs.

**The API, which is also the orchestrator.** The `http` entrypoint serves
`/v1` and advances runs: every pod that serves also leases runs, asks
their orchestrators what comes next, executes the steps and writes the
rows. Scaling the API is scaling the harness. A pod can run `internal`
instead, which answers only health and `/v1/internal/*`, for a service
that takes wakes from the platform and must not be a second way into the
API.

**The sweeper.** The repair pass that finds runs owed an advance, leases
that lapsed, timers that are due and reservations never settled, and
forgets old stream logs. On long-lived pods it runs inside every API pod
every thirty seconds under a shared lease, so nothing is deployed for it.
On a serverless runtime nothing stays up to run a timer, so it is the
`sweep` entrypoint, run as a job from a CronJob or Cloud Scheduler.

**The dispatcher.** Only in `push` mode. The one always-on process that
reads the wake outbox in Postgres and sends each wake as an HTTP request,
a Cloud Task or a Lambda invoke. A delayed wake waits in the outbox until
it is due, unless the sender can hold a delay itself, as Cloud Tasks and
the Lambda timer can. One replica is enough; it does no work itself. In the broker modes there
is no dispatcher, because RabbitMQ or Redis carries the wakes.

`migrate` is the fourth entrypoint, a job that runs before each rollout.
"Deployment" in `docs/operating.md` says which of these each host runs.

## Interrupts

One construct carries most of the product. A run advances until it needs
something it cannot produce itself; then it writes an interrupt row, goes
`waiting`, and lets go of everything. When the interrupt is resolved the
run is woken and advances again, on whichever pod picks it up.

```
wake → lease run → orchestrator.plan() → admit claims → execute step → record
      ↳ needs something?  open interrupt → status waiting → release lease
      ↳ resolved?         scheduler.wake(run) → advance again
```

`orchestrator.plan()` is the only place agents and workflows differ. The
harness does not know which it is running: it leases the run, reads what
is recorded, asks the orchestrator what comes next, executes exactly that,
and records it.

| | workflow | agent |
| --- | --- | --- |
| the orchestrator is | the definition | the model |
| the next step comes from | a deterministic function of what is recorded | what the model said last |
| so the workflow is | written up front | written one step at a time, and the run is its record |

Both checkpoint the same way, wait the same way, nest in each other and
are inspected with the same calls: the same thing with a different author
of the next step.

The kinds a run can wait on, and what resolves each:

| kind          | the run is waiting for                                   | resolved by                                          |
| ------------- | -------------------------------------------------------- | ---------------------------------------------------- |
| `tool_call`   | a tool's output                                          | the caller, or a worker that took the call on a lease |
| `approval`    | permission to make a tool call                           | a person or the app, one at a time or in bulk        |
| `sub_run`     | a child agent or workflow to finish                      | the child's finalize                                 |
| `human_input` | a person's answer to a question                          | the caller, with a timeout                           |
| `resource`    | capacity under a rate limit                              | the limiter's drain, when its booked time comes      |
| `timer`       | a point in time                                          | the sweeper or a delayed wake                        |
| `event`       | an external event matching a pattern                     | `POST /v1/events`                                    |
| `run_group`   | a group of runs started apart to settle                  | the group being closed and its last run finishing    |
| `model_call`  | a model's answer, for a model the caller calls           | the caller, after streaming the answer's chunks (`caller-models.md`) |

Everything that looks like a feature is one of these rows:

| the feature | the row |
| --- | --- |
| a sub-agent | a `sub_run` the parent waits on |
| a workflow inside an agent, an agent inside a workflow | the same `sub_run` with the other kind of child under it, to any depth |
| human approval | an `approval` in front of a `tool_call` |
| rate limiting | a `resource`: the step parks on it holding nothing, and the drain resolves it when its time comes |
| durable sleep, waiting for a webhook, fan-in over runs started apart | `timer`, `event`, `run_group` |
| tool workers | `tool_call` rows handed out on a lease |

What makes it hold:

- **It is a row.** A waiting run costs no memory, no connection and no
  pod, and a deploy can roll while ten thousand of them wait.
- **Every row carries its root.** A tool call three runs deep reaches the
  caller as an interrupt on the root run, so an application follows one
  tree and resolves what it sees without knowing how it was nested.
- **Resolving one is an ordinary write.** Batched with others on the pod,
  fenced against a stale pod; the wake it sends is at-least-once, the row
  is the truth, and the sweeper covers a wake that never arrived.
- **One endpoint.** `POST /v1/interrupts/{id}/resolve` takes a tool
  result, an approval, an answer or an event alike; the SDK's handlers are
  a thin layer over it. Cancelling a run cancels its open interrupts and
  the children behind its `sub_run` rows the same way.

The diagrams in `docs/diagrams.md` show this in motion: "One advance" is
the loop above as a flowchart, "An agent turn with a tool the caller runs"
is a `tool_call` from open to resolve, and "A sub-agent needing an
approval, seen from the root" is `sub_run`, `approval` and `tool_call`
stacked three deep and resolved from the root.

## Context

An agent's prompt has two kinds of content: the conversation so far, which
should be the same bytes every turn, and the things that are true right
now, which should not be stored at all: who the user is, today's date, the
schema of the table they are looking at, the skills that apply to what
they just asked. Junction keeps the two apart. The transcript is stored
once and rendered the same way each turn, with compaction applied as
markers over it rather than by rewriting it, so the prefix a provider's
prompt cache keys on stays stable. The dynamic part is a **turn context**:
fixed on the definition, or fetched from your application before every
turn through a `context` plugin, spliced into the prompt and never
written down.

```
┌ system prompt                      the definition's            ┐ stable
│ + context.system                   yours, this turn            │ small
├ stored transcript                  rendered the same each turn ┤ stable, grows only at the end
│   older turns, or a compaction marker standing in for them     │
│   + context.before                 yours, this turn            ┤ dynamic
│   newest user message              stored                      │
│   this run's turns and tool results                            │ stable
└ + context.after                    yours, read last            ┘ dynamic
  tools: the definition's + context.tools (a skill's), this turn
```

With the SDK, the application answers a signed request before each turn
with what to splice in:

```ts
import { agent, contextHandler, skill, tools } from '@junction/sdk';

const sql = skill({
  name: 'sql',
  instructions: 'When the user asks about data, write SQL against the schema below.',
  tools: [tools.direct('run_query', { input: QuerySchema, execute: runQuery })],
});

const analyst = agent({ name: 'analyst', model: 'claude-sonnet-5-5', plugins: ['app-context'], tools: [search], skills: [sql] });

// Your endpoint, named by the deployment's `app-context` plugin. Asked before every turn.
app.post('/junction/context', contextHandler({
  secret: process.env.JUNCTION_CONTEXT_SECRET!,
  resolve: async (request) => ({
    before: [factsFor(request.metadata.userId), sql.message()],   // ahead of the newest user message
    after: [schemaFor(request.metadata.conversationId)],           // read last
    tools: sql.definitions(),                                       // offered this turn only
  }),
}));
```

The request carries the run, its metadata and the conversation as the
model is about to see it, so the endpoint can decide per turn; the answer
is used for that turn and dropped. A skill's tools run in your process
like any direct tool. `docs/context-callback.md` has the request, the
answer and the signature.

## Rate limiting and resources

Junction is built for the case where thousands of runs call models and
third-party APIs at once, and the limits those providers impose are the
real constraint. So every costed step is booked a time to run before it
runs, against named **resources** with **policies** on them, and nothing
hits a provider on the hope that it has room.

### What a resource is

A resource is a key. Policies are matched against it, a GCRA bucket is
kept per key, and a step claims one or more keys with an estimate of what
it will use. Keys come in three families:

| family | key | who claims it |
| --- | --- | --- |
| model calls | `llm::<provider>::<model>::api-call`, `…::input-tokens`, `…::output-tokens` | every model turn, with an estimate from the prompt and the output ceiling; settled at the provider's reported usage |
| tool calls | `tool::<name>::invocation`, and `tool-queue::<queue>::in-flight` for a call on a queue | every tool call, held until its result comes back |
| yours | anything of the form `namespace:value`: `github:api`, `customer:acme`, `jobs:nightly` | whatever declares it |

Every key lives under an owner. `acme::github:api` is tenant `acme`'s
own capacity; `platform::llm::anthropic::…` is capacity every tenant
shares when the platform's own credentials pay. A key a caller declares is
placed under the calling tenant, so two tenants declaring `github:api`
get two buckets.

### Declaring one

The first two families are claimed for you. Yours go on the definition,
at whichever level the limit applies:

- **On a tool**, for the API the tool calls. Taken before the call is
  handed out, held until its result, and settled against what the result
  reports.

  ```json
  { "type": "direct", "name": "search_repos", "inputSchema": { … },
    "resources": [{ "key": "github:api", "estimate": 1 }] }
  ```

  The worker's result says what it actually used, `"usage": { "github:api": 3 }`,
  and the bucket is charged that rather than the estimate. An undeclared
  key in `usage` is a 422. An `estimate` of 0 is report-only: it never
  spends, but a step waits while the key is in debt.

- **On an agent or a workflow**, claimed before the first step and held
  until the run ends.

  ```json
  POST /v1/runs
  { "definition": { "kind": "agent", "name": "nightly-sync", …, "resources": [{ "key": "jobs:nightly" }] }, … }
  ```

- **On a workflow node**, in its `policy.resources`, or on the workflow's
  `defaults.resources` for every node. On a `tool` node it is held with
  the call like a tool's own; on an `llm` node it is held for the child
  agent's life.

Every declared key is checked when the run starts, so a malformed one is
refused up front rather than halfway through.

### Limiting one

A policy is a pattern over keys and a budget. There are two shapes:

```yaml
# a rate: 5 a second, bursting to 5
- { pattern: "github:api", capacity: 5, refillAmount: 1, refillPeriodMs: 1000 }
# 8,000 output tokens a minute on any model, bursting to 400,000
- { pattern: "llm::*::*::output-tokens", capacity: 400000, refillAmount: 8000, refillPeriodMs: 60000 }
# a concurrency cap: at most 5 in flight, slots back when the call settles
- { pattern: "github:api", capacity: 5, refillAmount: 0, refillPeriodMs: 1000, returnsOnRelease: true }
```

Policies live in three layers, and the most specific pattern wins, with
the tenant's own beating a default of equal specificity:

| layer | where it is set | governs |
| --- | --- | --- |
| `defaults` | `platform.defaultPolicies` in the deployment config | every tenant's own keys, each tenant on its own bucket |
| `tenant` | `tenants[].policies` in the config, or `PUT /v1/policies` under the tenant's header while the service runs | that tenant's keys |
| `platform` | `platform.policies` | `platform::` keys: capacity all tenants draw on together |

A tool queue's `maxConcurrency` is written as a concurrency policy beside
the owner's others. `GET /v1/policies/resolve?key=…` says which policy a
key lands on. Leave the defaults out and a conservative built-in cap on
model calls applies.

### What happens at run time

```
step claims its keys
  → booked a time (GCRA, one clock per key)
      now?              run
      soon?             park the frame, wake at that time
      past the horizon? open a resource interrupt, queue on the key
                          → the drain books the queue in fair order → wake
  → run, settle at actual usage (or refund on failure)
```

- **Booked, not refused.** A claim moves the key's clock forward and says
  when the step may run. Several keys book together, at the latest of
  their times, all or nothing.
- **Past the horizon, the wait is fair.** The horizon is 30 s on a
  tenant's key by default and 2 s on a `platform::` one. A drain per key
  books its queue across tenants by fair share, within a tenant by run
  priority and then age. Ten thousand runs cannot starve ten, a large
  request is never skipped for a smaller one, and a tenant turned away by
  one of its own keys does not hold the shared key's queue.
- **Claimed where the work starts.** A queued tool call is paced at
  hand-out: a worker is leased only calls whose keys allow them now, a
  pushed call is sent only when its time has come, and the worker reports
  when it started, so the rate the provider saw is the rate that was
  booked. A call behind an approval holds nothing until it is approved.
- **A crash leaks nothing.** Reservations are leased. A dead pod's are
  refunded when it is reaped or the lease lapses, and a settle after the
  lapse still charges what was used. A tool call keeps its reservation
  while it is redelivered, since it is the same call, and gives it up when
  the call closes. Cancelling a run releases everything it and its
  children hold.

### Semaphores

A semaphore is a key with a concurrency policy: `returnsOnRelease: true`,
`refillAmount: 0`, and `capacity` is the number of slots. A claim takes
its `estimate` in slots (default 1), waits if that many are not free, and
gives every one back when it settles, whatever the work used. What makes
it a semaphore rather than a rate is *where the slot is held*, and that
is decided by where the key is declared:

| declared on | the slot is held | so it bounds |
| --- | --- | --- |
| a tool's `resources` | from the call being handed out until its result arrives | calls of that tool in flight, wherever they run |
| an `agent` or `workflow` tool's `resources` | for the child run's whole life | sub-agents or sub-workflows running at once |
| an agent's or workflow's own `resources` | from before the first step until the run ends | runs of that process running at once |
| a workflow node's `policy.resources` | for the node's step; on an `llm` node, for the child agent's life | instances of that node in flight, across every run |
| a tool queue's `maxConcurrency` | per call, from hand-out to result | what the queue's workers are given at once |

Some shapes that fall out of this:

- **One at a time against an API.** The tool declares `github:api`; the
  policy is `capacity: 1`. Every call of every tool declaring that key,
  from every run of the tenant, goes through one at a time.

- **At most three of this job running.** The agent or workflow definition
  carries `resources: [{ "key": "jobs:nightly" }]`; the policy has
  `capacity: 3`. A fourth run starts, claims before its first step, finds
  no slot and waits, holding nothing, until one of the three finishes.

- **A slot per customer.** The key carries the customer,
  `customer:acme`, and one policy covers them all with a pattern:
  `pattern: "customer:*", capacity: 2`. A bucket is kept per key, so each
  customer gets two slots of its own, not two shared.

- **Weighted.** A tool that opens four connections declares
  `{ "key": "db:connections", "estimate": 4 }` against a policy of
  `capacity: 20`. It waits until four are free and returns four.

- **Fan-out with a cap.** A `map` node's `concurrency` bounds the fan-out
  within one run. To bound it across runs too, put the key on the node's
  `policy.resources`: every instance of that node, in every run, shares
  the slots.

- **Rate and concurrency on the same thing.** A policy is one or the
  other. Declare two keys on the tool, `github:api` under a rate policy and
  `github:inflight` under a semaphore; the step claims both and runs when
  both allow, all or nothing.

A full semaphore waits like any full key, on a `resource` interrupt, and
the drain lets the next waiter in when a slot returns. `refillPeriodMs` is
required by the policy's shape and unused.

### Why approvals live in Junction

The application runs the tools, so the obvious design is to let it handle
approvals too: hand it the call, let it check its own permissions, run the
call or not, and post the result. It owns the users and the policy, so
that is where the decision belongs.

The decision still belongs there. What cannot live there is the gate,
because of the limiter. Resources are claimed where the work starts, and
in that design the work starts when the call is handed out:

| if the gate were the application's | then |
| --- | --- |
| a call takes a person the night to approve | its slot or booked time is held all night |
| five approvals are pending on a semaphore of five | every other caller of that API is blocked |
| the approval is on a rate key | capacity is booked for work that may never happen, spent on nothing or refunded long after its window |
| nothing is claimed at hand-out and the application claims when it runs the call | Junction can pace nothing, and the limit has moved into the application after all |

So an approval is an interrupt Junction opens in front of the `tool_call`,
with the call's claims written on it and no reservation. The application
answers it, through its own permission check, and only then does a
`tool.approved` step book the claims and the call go out at its booked
time.

> The application decides; Junction holds the door.

The same reasoning puts pausing, cancellation and queue hand-out inside
Junction: anything that decides whether or when work happens has to be
known to the thing that books the work's time, or the bookings are wrong.

`docs/metering.md` has the full mechanism, including the arithmetic and
what is still open.


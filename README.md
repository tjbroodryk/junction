<div align="center">

# Junction

**A durable harness for AI agents and workflows, built to self-host.**

[Docs](#documentation) · [Features](docs/features.md) · [SDK](packages/sdk/README.md) · [Architecture](docs/architecture.md) · [Contributing](CONTRIBUTING.md)

</div>

---

### What is Junction?

Junction is a standalone, multi-tenant service that runs agents and
workflows as a checkpointed state machine on Postgres. Every step is a
**frame** written under a deterministic key, and a **run** is the sequence
of them. Nothing stays awake between steps, so a run survives a deploy and
resumes on any pod, after any amount of time.

Junction never runs your tools. When a run needs something it can't
produce itself (a tool's output, an approval, a sub-agent, a person's
answer, a timer, an event), it writes an **interrupt**, stops, and your
system resolves it through one endpoint. A GCRA limiter books every model
call and tool call a time to run, so ten thousand runs at once still reach
a provider at the rate it allows.

It sits behind your application's own API on Kubernetes, ECS, Knative,
Cloud Run or Lambda, from one image.

### Get started quickly

You need Bun and Docker.

```bash
bun install
docker compose up -d --wait     # Postgres + Redis; migrations apply on first boot
cp apps/api/.env.example apps/api/.env
bun run dev                     # the API on :3002, the console on :5173
```

Every request carries the service key from `apps/api/.env`
(`JUNCTION_API_KEY`) and names its tenant. The first request naming a
tenant creates it.

```bash
curl -s localhost:3002/v1/models \
  -H "authorization: Bearer $JUNCTION_API_KEY" \
  -H 'junction-tenant: local'
```

Then run an agent from the SDK:

```ts
import { z } from 'zod';
import { Junction, agent, tools } from '@junction/sdk';

const junction = new Junction({ apiKey: process.env.JUNCTION_API_KEY! });
const acme = junction.tenant('acme');   // one client per tenant; cheap, make one per request

const searchDocs = tools.direct('search_docs', {
  input: z.object({ query: z.string() }),
  resources: [{ key: 'docs:search', estimate: 1 }],   // what one call costs, on which key
  execute: async ({ query }) => docs.search(query),   // runs here, in your process
});

// Once, for this tenant: the limit on that key. The deployment config can
// own it instead.
await acme.policies.put({ pattern: 'docs:search', capacity: 5, refillAmount: 5, refillPeriodMs: 1000 }); // 5 a second

const support = agent({ name: 'support', model: 'claude-sonnet-5-5', tools: [searchDocs] });

const { output } = await acme.agents.run(support, { prompt: 'How do I export?' });
```

Junction runs the model loop. When the model calls `search_docs`, it
claims one unit of `acme::docs:search`, waits for its booked time holding
nothing, opens a `tool_call` interrupt and stops. The SDK runs `execute` in
your process and posts the result, and the run wakes for its next turn.
Junction never sees the handler, your credentials or the docs. Leave
`execute` out and the interrupt waits for a worker on a queue, or a person.

[`docs/deployment.md`](docs/deployment.md) covers the service key and
tenants; [`docs/operating.md`](docs/operating.md) covers running it for
real.

### When should I use Junction?

When agents are a background job and not just a chat box: thousands of
runs at once calling models and third-party APIs through tools, where the
providers' rate limits are the real constraint and a retry storm is what
you get without a limiter. Junction serves ad hoc chats too, and a stock
`useChat` frontend works against it unmodified, but it is designed first
for large batches.

It also fits when the run has to be data your application owns. Every
run, frame and interrupt is a row you can read, replay from, retain and
partition, in a Postgres you run. Approvals, pauses and cancellation sit
next to the limiter, so a call waiting on a person holds no capacity.

If you want durability for arbitrary code, a durable execution engine is
a better fit. If you want an agent inside one request, an agent SDK is.
[How does Junction compare?](#how-does-junction-compare) has the detail.

### Features

**Agents and workflows**

- [Agents](packages/sdk/README.md): a model in a loop over tools, with
  structured output and a turn limit
- [Sub-agents](docs/harness.md): an `agent` or `workflow` tool starts a
  child run the parent waits on; several can start in one turn
- [Workflows](docs/workflows.md): blocks of typed nodes (`llm`, `tool`,
  `branch`, `map`, `wait_event`, `collect`, …) wired by CEL references and
  validated before they run
- [Fan-out, dedupe and collections](docs/workflows.md): `map` with a
  concurrency cap, collections that flush into a run on a count or a cron
- No stored definitions: every run brings the agent, workflow or tool it
  runs, and `GET /v1/runs?process=` finds every run of one

**Interrupts and control**

- [One endpoint](docs/architecture.md#interrupts): a tool call, an approval,
  a sub-run, a person's answer, a timer, an event or a capacity wait, all
  resolved at `POST /v1/interrupts/{id}/resolve`
- [Tool workers](docs/tool-workers.md): queued calls taken by pull,
  RabbitMQ, Redis or Lambda, under a lease, redelivered when a worker dies
- [Approvals](docs/architecture.md#why-approvals-live-in-junction): a call
  behind an approval claims no capacity until it is approved
- Cancel a run, a group or a tenant in one write; pause, resume, and
  replay from any frame
- Retries with backoff, [model failover](docs/plugins.md) with a breaker
  shared across runs, and crash recovery from the rows alone

**Rate limiting and fair metering**

- [Resources and policies](docs/architecture.md#rate-limiting-and-resources):
  every model call, tool call and key you declare is booked a time (GCRA)
- [Semaphores](docs/architecture.md#semaphores): concurrency caps on a
  tool, a process, a workflow node or a queue
- [Fair queues](docs/metering.md): once a key is full, tenants drain by
  fair share and runs by priority, then age
- A usage ledger prices every call

**Conversations and context**

- `useChat`-compatible endpoint: an AI SDK frontend drives Junction with no
  client library
- [Messages](docs/harness.md) queued for the next run, steered into the
  current one, or replacing it; streams that survive a reload or a deploy
- [Compaction](docs/compaction.md) by per-tenant policy, as markers over
  the transcript so the prompt cache prefix stays stable
- [Turn context](docs/context-callback.md) fetched from your application
  before each turn, spliced in and never stored

**Models, tenants and credentials**

- [A model catalog](docs/models.md) with deployments on Azure and Bedrock
- [Models you call yourself](docs/caller-models.md): the turn becomes a
  `model_call` interrupt, and no provider key is kept in Junction
- Tenants named per request and created on first use, each with its own
  keys, policies, credentials, pauses and usage
- [Tenant credentials](docs/deployment.md) sealed in a vault under a local
  key or KMS, or [fetched from your API](docs/credential-callback.md) per call
- [Plugins](docs/plugins.md) opted into per run: failover, routing,
  structured output, context, [a model-call cache](docs/llm-cache.md)

**Operating it**

- One image, on Kubernetes, ECS, [Knative, Cloud Run or Lambda](docs/runtimes.md)
- [Adapters](docs/operating.md#operating-modes) for the scheduler, event
  bus, liveness and tool transport on Postgres, Redis or RabbitMQ
- One [deployment config](docs/deployment.md) that can own every tenant,
  key and policy
- [Partitioning](docs/partitioning.md), Prometheus metrics, OTLP traces,
  dated API versions
- An operations console in `apps/web`: runs, frames, groups, resources and
  pauses

[`docs/features.md`](docs/features.md) lists every feature with what it
does and where it is documented.

### Performance

The in-cluster load test runs two
million workflow runs against one 16-core Postgres with RabbitMQ and Redis:

| | measured |
| --- | --- |
| tool calls resolved | ~1,650 a second |
| runs completed | ~235 a second, none failing |
| the limit | Postgres at 16 of 16 cores; everything else has headroom |

That is about 7,000 state transitions a second counted Temporal's way.
[`docs/database.md`](docs/database.md) has the comparison, its caveats, and
what it took to get Postgres there.

### Documentation

| | |
| --- | --- |
| [Architecture](docs/architecture.md) | how it fits beside your app, concepts, interrupts, context, rate limiting |
| [The harness](docs/harness.md) | the design: runs, frames, the advance loop, conversations |
| [Workflows](docs/workflows.md) | the definition and the SDK |
| [SDK](packages/sdk/README.md) | agents, tools, handlers, `runs.attach` |
| [Tool workers](docs/tool-workers.md) | queues, leases, push transports |
| [Metering](docs/metering.md) | the limiter, fair queues, the arithmetic |
| [Plugins](docs/plugins.md) · [Context](docs/context-callback.md) · [Credentials](docs/credential-callback.md) | per-run behaviour and callbacks to your API |
| [Models](docs/models.md) · [Caller models](docs/caller-models.md) · [Compaction](docs/compaction.md) · [Model cache](docs/llm-cache.md) | the model side |
| [Deployment](docs/deployment.md) · [Operating](docs/operating.md) · [Runtimes](docs/runtimes.md) | config, modes, hosts, sizing |
| [Database](docs/database.md) · [Partitioning](docs/partitioning.md) | the schema under load, and aging it out |
| [Environment](docs/environment.md) | every variable the service reads |
| [Diagrams](docs/diagrams.md) | how a run moves, drawn |
| [Testing](docs/testing.md) | the four test layers |

### How does Junction compare?

Junction sits between the agent SDKs, which give you the model loop, and
the durable execution engines, which give you durability for any code. It
is the agent-shaped parts of the first on the durability of the second, as
a service your application drives with data.

![Two overlapping circles: agent SDKs on the left (the model loop, tools, prompts, streaming, for one request in your process), durable execution engines on the right (journaled progress, retries, crash recovery, activities and signals, for any code), and Junction in the overlap: runs as rows, interrupts, approvals, sub-agents in workflows, compaction and failover, rate limiting fair per tenant, self-hosted behind your API](docs/images/where-junction-sits.png)

<details>
<summary><b>Junction vs. agent SDKs</b> (Vercel AI SDK, OpenAI Agents SDK, Cloudflare Agents, LangGraph)</summary>

<br>

An agent SDK is the fastest way to a working agent: a model, a system
prompt, some tools, a stream to the UI. A harness is what you find you
need once the agent is in production, and most of it is not about the
model at all.

| | an agent SDK | Junction |
| --- | --- | --- |
| **The loop** | Runs in your process for the life of the request. A deploy, a crash or a timeout ends it. | The same loop as a run of frames in Postgres. Nothing stays awake between steps, so it survives a deploy and resumes on any pod, after any amount of time. |
| **Tools** | Run inline, where the loop runs. | Handed out as interrupts: by hand, by workers on a queue, behind an approval, and paced by the limiter as they leave. |
| **A person in the loop** | A pattern you build: persist the state, wait, reload it when the answer comes. | An `approval` or `human_input` interrupt. The run holds nothing while it waits, and a call behind an approval claims no capacity until it is approved. |
| **Sub-agents and workflows** | An agent calling an agent, in one process, for as long as the request lasts. | Child runs waited on as interrupts. A workflow of typed nodes can call agents, an agent can call workflows, to any depth, with fan-out, dedupe and collections. |
| **Context** | You count tokens and trim, and rebuild the prompt each turn. | A stable transcript, compacted by per-tenant policy before the turn that would overflow, keeping the originals; and a turn context your application supplies each turn and nothing stores ([Context](docs/architecture.md#context)). |
| **Failure** | A retry loop around the call. | Retries with backoff, model failover with a breaker shared across runs, and crash recovery from the rows. |
| **Rate limits** | Each process backs off on a 429. At scale, the traffic jam. | Every model call and tool call booked a time to run, fair across tenants when a key is full, paced where the call leaves. |
| **Tenancy** | Yours to build. | Tenants named per request, with their own keys, policies, credentials, pauses and usage. |
| **Afterwards** | A trace, if you added tracing. | Every run, frame and interrupt as rows your application reads, replays from, retains and partitions. |

Some of these SDKs have part of this: durable state on a vendor's
platform, a checkpointer you point at a database, handoffs between agents.
None has the limiter, and none treats the run as data your application
owns.

</details>

<details>
<summary><b>Junction vs. durable execution engines</b> (Temporal, Restate)</summary>

<br>

Junction's first versions ran their steps on Restate and Temporal. Both do
what they promise: a function's progress is journaled, and a crash resumes
it where it stopped. Junction left them for reasons that have more to do
with what the product is than with what they do.

| | a durable execution engine | Junction |
| --- | --- | --- |
| **The unit** | A function. A turn, a tool call, a sub-agent and an approval are all "some code that awaited something", and every guarantee about them is rebuilt in each handler. | A run of frames, with a closed list of things it can wait on. The harness knows what a tool call is, so it can approve it, lease it to a worker, rate-limit it and redeliver it. |
| **What you write** | The orchestration, as code deployed next to the engine and versioned with it. The engine owns its state. | A definition, as data: an agent, a workflow or a tool, posted with the run. The run's state is rows you can read. The SDK only builds that definition. |
| **The callback** | Activities, signals, queries, side effects, awakeables: a wide surface, each a place where the application and the engine hold state about each other. | One: the interrupt. Junction says what it wants, the application answers at one endpoint. |
| **Changing code under a run** | Resuming is replay: the function runs again from the top against its journal, so the code path must match what was journaled. Change it between deploys and an in-flight run breaks, unless you version every change. | Nothing is replayed. An advance reads the rows and asks only what the next step is, so the code that plans it can change between one advance and the next, and a run started on one version carries on under the next, provided a step's key still means what it meant (the first rule in [CONTRIBUTING.md](CONTRIBUTING.md#the-rules-worth-knowing-before-changing-anything)). A definition travels with its run, so changing it touches new runs only. |
| **Retention** | A setting on the engine. The journal is kept for the engine's replay, in the shape of your function calls. | Yours. The frames, transcript and interrupts are the record of what an agent did, kept by tenant, by partition, in a bucket after it is detached. |
| **Rate limiting** | Not included. Left to backoff and retry, a batch of runs jams: every run hits the provider, most are refused, all retry together, and the backlog grows behind a wall of rejected calls. | In the harness. Every call is booked a time before it goes, and a worker is handed only the calls that may start ([Rate limiting and resources](docs/architecture.md#rate-limiting-and-resources)). |

The last row is the one that matters most for agentic work at scale.

</details>

<details>
<summary><b>Junction vs. Postgres task queues and durable-step libraries</b></summary>

<br>

Closer to Junction in keeping state in your own database, but durability
for your code again, with the agent-shaped parts (the model loop, tool
hand-out, approvals, the limiter) left to you.

</details>

### Contributing

[`CONTRIBUTING.md`](CONTRIBUTING.md) has the local setup, the ports, the
checks, and the rules worth knowing before changing anything.

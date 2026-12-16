# Tool workers

A direct tool's calls are normally resolved by whoever started the run:
`workflows.run` and `agents.run` follow the run's events and run each
handler as its call opens. That ties the tools to that one process, and to
an open event stream per run.

A run can instead send its tool calls to a **tool queue**, for workers in
other processes to run.

```ts
// The caller: starts the run and waits for it, but runs no tools.
const { output } = await junction.workflows.run(spec, { input, toolQueue: 'billing' });

// A worker, anywhere, on the service client: runs the queue's calls for every tenant.
const worker = service.workers.serve({ queue: 'billing', tools: [charge, refund], concurrency: 32 });
```

## Queues

A queue is the install's name for a pool of workers that can run some
tools, shared by every tenant's runs. Nothing registers it: a run names it,
and a worker serves it. Names
are 1–64 of letters, digits, `-` and `_`, because a push transport may make
an AMQP queue or a Lambda function name out of one.

- `toolQueue` on `POST /v1/runs` (`StartOptions.toolQueue` in the SDK) sends
  every direct tool call of the run to that queue. Child runs, a sub-agent's
  say, inherit it.
- `queue` on a direct tool definition (`tools.direct(name, { queue })`) sends
  that tool's calls to its own queue, whatever the run says.
- A call with neither is the caller's, as before.

The SDK's `runs.follow`, which follows the run's event stream resolving calls,
leaves a queued call alone even when it has a handler for the tool, so the
caller and a worker never both run it.

One worker can serve several queues: `serve({ queue: ['billing', 'email'], tools })`.
A lease names up to 20 queues (`POST /v1/tool-calls/lease` takes `queues`),
waits on all of them at once, and takes the ready calls across them by their
run's `priority` (0–9, higher first, oldest first among equals). With
`order: 'listed'` (`serve({ queue: ['urgent', 'bulk'], order: 'listed' })`)
it takes the first queue's calls before the second's, each by priority.
The lease returns them in that order. A call's priority is its run's, read
when it is offered, so on a lease for every tenant one tenant's urgent run goes ahead
of another's routine one. Over RabbitMQ the
worker consumes each queue on one channel, sharing its `concurrency`, and
neither applies: the broker delivers in the order calls were sent. Over
Redis the same holds, each read taking from all the worker's queues at once. A worker
only leases calls to the tools it has handlers for, so two pools can share a
queue name between different tools.

### `maxConcurrency`

The deployment config can bound how many of a queue's calls are out at
once: offered to its workers and not yet resolved.

```yaml
platform:
  queues:                 # every tenant's queue of that name, each counted on its own
    billing: { maxConcurrency: 32 }
tenants:
  - id: acme
    queues:
      billing: { maxConcurrency: 8 }   # acme's own, over the platform's
```

A queue left out, or listed without `maxConcurrency`, is unbounded. A call
past the bound is not offered: its step waits in the fair queue and goes
when a result frees a slot, fairly across runs. It is a concurrency key
like any other, `<tenant>::tool-queue::<queue>::in-flight`, that every call
to the queue claims, so it shows in the limiter's metrics and holds the same
on either limits store. Only a policy written for queues governs it: a
catch-all (`*`) does not.

## How calls reach workers

The `tool_call` interrupt is the truth about a call, as for any call, and
also where a queued call is in being handed out: its `handout_*` columns say
which queue, whether it is `waiting` on an approval, `ready` or `leased` to a
worker, until when, and how many times it has been handed out (`handouts`). A
call is offered (`ready`) once it may run: when it opens with nothing in front
of it, when its approval is granted and its resources claimed, and when a
retry's backoff is up. An approval override that newly requires its tool
takes a `ready` call back to `waiting`; one already `leased` is left with
its worker. A lease
or hand-out only takes a `ready` call whose interrupt is still open and not
awaiting an approval or a retry, so a call
closed any other way (its run cancelled, a deadline) leaves nothing to clear
up: it is simply no longer open.

The deployment picks how calls are delivered, with `JUNCTION_TOOL_TRANSPORT`.
Callers only ever name queues, so the same code runs on any deployment.

| `JUNCTION_TOOL_TRANSPORT` | How a worker gets calls | SDK |
|---|---|---|
| `pull` (default) | `POST /v1/tool-calls/lease`, which waits `waitMs` for calls (default 20s, at most 30s). A `tool_queue.ready` signal on the event bus wakes waiting leases on any pod. Without `Junction-Tenant` a lease takes every tenant's calls on its queues, and any tenant's new call wakes it. | `service.workers.serve` |
| `rabbitmq` | A persistent message per call on `<prefix>.tools.<queue>`, every tenant's calls on that queue together, via the direct exchange `<prefix>.tools`. Uses `RABBITMQ_URL` and `RABBITMQ_PREFIX`. | `serveRabbitMq` from `@junction/sdk/rabbitmq` |
| `redis` | An entry per call on the stream `<prefix>:{tools}:<queue>`, every tenant's calls on that queue together, read through the consumer group `workers`. Uses `REDIS_URL` and `REDIS_PREFIX`. | `serveRedis` from `@junction/sdk/redis`, given a `Redis`, or a `Cluster` with `REDIS_CLUSTER=on` |
| `lambda` | An asynchronous invoke of `JUNCTION_LAMBDA_TOOL_FUNCTION`, with `{queue}` replaced by the queue, carrying as many calls as fit in 240 KB. | `service.workers.lambdaHandler` |

### Which tenant a worker serves

A tenant is how the install segments its workloads, as fine as one end
user, so a queue is the install's and a worker serves every tenant's
calls on it. Workers are the install's own and hold its service key
(`JUNCTION_API_KEY`). On RabbitMQ there is one broker queue per queue
name, and on Redis one stream; on pull, a lease without `Junction-Tenant`
takes any tenant's calls, each `ToolWork` carrying its `tenantId`. So one
worker serves a queue for everyone:

```ts
new Junction({ apiKey: process.env.JUNCTION_API_KEY }).workers.serve({ queue: 'billing', tools: [charge, refund] });
```

The worker names the tenant each call came with in `Junction-Tenant` on
`POST /v1/interrupts/{id}/resolve` and `POST /v1/tool-calls/{interruptId}/renew`.
The SDK's workers do this for every call.

A lease that names a tenant takes only that tenant's calls.

## Many workers, many pods

Any number of workers can serve one queue, from any number of processes:
- **pull:** a lease takes calls with `FOR NO KEY UPDATE SKIP LOCKED`, so two workers never get the same call.
  A lease waits on whichever API pod it reached. The signal that wakes it goes over the event bus, so
  with more than one API pod the bus must be `postgres`, `rabbitmq` or `redis`, not `memory`; a lease also looks
  again every five seconds regardless.
- **rabbitmq:** the workers are competing consumers on the queue, each taking up to its `concurrency`
  (the channel's prefetch).
- **redis:** the workers are consumers in one group on the stream, each reading only as many as it has
  free slots. A worker renews the calls it holds; another takes any left unrenewed for `claimIdleMs`
  (a minute), which is how a dead worker's calls move on, ahead of their lease.
- **lambda:** every invoke is its own execution, so Lambda scales the function with the calls, up to its
  concurrency limit. A throttled async invoke is retried by Lambda itself.

## Rate limits at the worker

A call a worker is given is one it may start now. A tool's rate limit is
applied as calls are handed out, not as the run gets to them: a lease takes
only the calls whose keys' pace lets them go now, in the lease's order, and when none
can, waits until the soonest may, still woken by new calls. A push adapter
sends a call when its time comes. The worker runs it at once, and the SDK
resolves it with `startedAt`, when the handler began, so the rate the tool saw
can be checked.

A worker that is busy takes nothing, so on pull the limit holds at the
tool even when workers fall behind. On a push adapter a message sent while
every worker is busy waits in the broker and starts when one frees up; a
queue's `maxConcurrency` at or below what its workers run at once keeps
that from happening.

## Leases

A call handed to a worker is that worker's until its lease runs out: what
the lease asked for (default 60s), or `JUNCTION_TOOL_LEASE_MS` for a push
adapter (default five minutes). The SDK renews at half-time while the handler
runs (`POST /v1/tool-calls/{interruptId}/renew`). A call whose lease lapses unresolved
is requeued on the next sweep and goes out again, with `handout` one higher: a dead worker,
a message that never arrived, a Lambda that timed out.

So a call is handed out at least once. The first result wins and a later one comes
back `applied: false`, but the tool itself may have run twice; a handler with
side effects should key them on the call (`context.interrupt.id`, or the
payload's `toolCallId`). When a renewal finds the call gone (resolved
elsewhere, cancelled, or handed out again), the SDK aborts the handler's
`signal` and resolves nothing.

A tool runs again only when its worker never got a result in. A result the
API could not take (a pod gone mid-request, a 5xx, the network) is sent
again, not the work done again: the SDK keeps renewing the call while it
retries, for up to `resolveRetryMs` (default 15 minutes). Each result carries
the `handout` it is for, so one that landed with its response lost comes
back `applied: true, replayed: true` the second time, and the worker knows
its result stood. A call found closed meanwhile (404, 409) needs nothing
more. A RabbitMQ or Redis worker acks a call once its tool has run, resolved or not:
requeued, the tool would run again; one whose result never got in goes out
again when its lease lapses.

On the API, workers' results on a pod are written in resolve batches, with
every other resolution made outside a transaction (a child run finishing, a
timer, a cancel; the drain's grants go as one statement of their own): a
result goes at once while fewer than
`JUNCTION_RESOLVE_BATCHES` statements (12 by default) are out, and those
arriving while they are go in the next.
Nothing is resolved before its statement commits, so a pod lost with results
queued leaves those workers with an error to
retry, never a false success.

A worker never hangs up on a lease, because the server cannot always tell
that it did: under Bun, a client that goes mid-wait looks like one still
waiting, and the lease would take calls for nobody. So `stop()` asks for no new
leases, lets the one in hand finish (at most `leaseWaitMs`, default 10s),
runs what it brought, and waits for every call in hand to be resolved.
Handlers are not aborted by a stop, only by losing their call. Where the
runtime does report a client gone (Node), the lease requeues what it took
at once.

Retries work as for a caller's tools: a handler that throws a `ToolError`
with `retry` puts the call back after its backoff, and it is offered to the
queue again then.

## What is measured

- `junction_tool_calls_handed_out_total{via}`: leased (`pull`) or sent by a
  push adapter.
- `junction_tool_call_leases_lapsed_total`: calls handed out again because
  their worker went quiet.

## The caller's side

A caller in worker mode has nothing to resolve, so `workflows.run` and
`agents.run` started with a `toolQueue` don't follow the run's event stream.
Rather than `runs.follow`, they call `runs.waitForEnd`, which polls the route
`GET /v1/runs/{id}/wait`, a long-poll that wakes only when the
run's own status moves and returns the run once it has finished: one read
per change of status, where the event stream re-reads the whole run on
every step. Passing `onEvent` asks for every event, so it keeps the stream.

## Not done yet

- A webhook adapter, pushing calls to a URL per queue.
- A client other than the SDK that hangs up mid-lease, on a server that can't
  tell (Bun), leaves what that lease took leased until the lease runs out.

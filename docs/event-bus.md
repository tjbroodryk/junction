# The event bus

The harness publishes what happens to runs and interrupts, and anything in the
service can listen, on any pod. The transport is chosen at boot with
`JUNCTION_EVENT_BUS`: `postgres` (the default, needing nothing new),
`rabbitmq`, `redis`, or `memory` for one pod. Code above `src/event-bus` never
knows which.

## Publishing

Inject `EVENT_PUBLISHER` and call `publish`:

```ts
await this.events.publish([
  { type: 'run.completed', tenantId, key: run.id, payload: { runId: run.id } },
]);
```

A publish inside a `UnitOfWork` transaction is held until it commits, so
nobody hears about a write that rolled back. The cost is that a pod dying
between commit and send loses the event. That is fine for notifications about
rows, and the rows stay the truth: a subscriber that cannot miss anything
reads the table it cares about rather than trusting the stream to be complete.
`publish` never throws at its caller. A failed send is logged.

`signal` is for things too frequent to be worth storing. The LLM executor
sends `stream.appended` every time it flushes chunks. Only broadcast
listeners get signals, and losing one costs a reader a second. The signals
sent today:

| type | when | key |
| --- | --- | --- |
| `stream.appended` | the LLM executor flushed chunks | run id |
| `step.started` / `step.ended` | a step's attempt started, or ended however it ended | run id |
| `tool_queue.ready` | tool calls were offered on a queue (`payload.queue`), for the `pull` transport's waiting lease polls | null |
| `tenancy.tenants_changed` | a tenant's row changed (its key mode, disabled, or managed by the config); each pod drops the copy it holds | tenant id |
| `limits.policies_changed` | a scope's limit policies changed; each pod drops the policies it holds for it (`tenantId` is the tenant, or `platform` for the other two scopes) | the scope: a tenant id, `platform` or `defaults` |

Event types are dotted words, `[a-z0-9_-]` per word. `key` is the aggregate
the event is about, and every harness event uses the run id.

## Subscribing

Inject `EVENT_BUS` and subscribe from a constructor or `onModuleInit`. The
bus starts at application bootstrap, after every module has registered.

```ts
bus.subscribe({
  name: 'webhooks',              // the consumer group
  topics: ['run.completed', 'interrupt.*'],
  delivery: 'group',
  maxAttempts: 8,
  handle: async (event, { attempt }) => { … },
});
```

Topics are AMQP patterns: `*` is one word, `#` is zero or more. `run.#`
matches `run`; `#.failed` matches `run.failed` and `failed`. All four
transports (Postgres, RabbitMQ, Redis and the in-memory one tests use) match
the same way, and `test/event-bus/topics.test.ts` pins it.

**`group`** delivery means each event is handled once per subscription name
across the deployment. Pods running the same name compete. It is at least
once, so handlers must be idempotent on `event.id`. A handler that throws is
retried after 1s, 2s, 4s… (capped at a minute), and after `maxAttempts`
(default 5) the event is dead-lettered. A group sees events published after it
first registered, never earlier ones. Ordering is not promised: under retries
and several pods, `run.completed` can be handled before `run.waiting`. Carry
what you need in the payload or re-read the row.

**`broadcast`** delivery means every live pod gets every event. Nothing is
stored, a throwing handler is logged and forgotten, and a pod that was down
missed it. Two users today: `RunSignals` wakes this pod's SSE readers when
their run moves on another pod, and `Harness` aborts its in-flight steps for a
run on `run.cancel_requested`. A reader woken only by `stream.appended` for a
turn it already follows reads that step's log from its cursor and leaves the
run rows alone; anything else, a turn it has not seen, or a second without a
reload sends it back to the rows. Wakes are at least 150ms apart, so a burst
of 50ms flushes is one read.

`stream.appended` is only sent to the pods following the run or its root.
Each pod records the runs it follows in `run_watcher` (UNLOGGED), heartbeated
every 10s and lapsing after 30s, so a dead pod or a frozen Lambda stops
counting on its own. The writer wakes its own pod's readers directly, asks the
table which other pods are reading at most once a second per run, and gathers
flushes for 150ms (the readers' own gap between wakes), keeping the latest seq
per step. Each tick goes out through `signalTo`, addressed by pod:

- RabbitMQ: one message per pod, routing key `to.<podId>`, bound only to that
  pod's broadcast queue. No pod sees another's.
- Redis: one PUBLISH per pod, on that pod's channel `<prefix>:bus:pod:<podId>`.
- Postgres: one statement per tick, packed into as few NOTIFYs on
  `junction_signal_to` as fit under 8000 bytes; every pod hears them and keeps
  only entries naming it. Fewer NOTIFYs beats less parsing here, since each
  one is a turn at the lock every notifying commit takes.

The batch is also sent when a turn's stream ends, so a Lambda frozen after its
advance holds nothing back. With no remote reader a streaming step sends
nothing; a reader that attaches mid-turn reads on attach and is caught up by
its fallback poll until the writer's next check sees it. If the table cannot
be asked, the flush is broadcast to everyone, as before.

## What the harness publishes

| type | when | payload |
| --- | --- | --- |
| `run.created` | `RunService` creates a run, a child or a replay | run summary |
| `run.waiting` | an advance parks on open interrupts | run summary |
| `run.cancel_requested` | `RunService.cancel`, once per run | run summary, `reason` |
| `run.completed` / `run.failed` / `run.cancelled` | `Harness.finalize` | run summary, `error` |
| `interrupt.opened` | `InterruptService.open` | id, kind, key, `payload` |
| `interrupt.resolved` / `interrupt.expired` / `interrupt.cancelled` | any status change | id, kind, key, `resolvedBy` |
| `interrupt.retrying` | a tool call the caller marked retryable waits out its backoff; it is announced as `interrupt.opened` again when handed out | id, kind, key, `attempt`, `retryAt`, `lastError` |
| `stream.appended` (signal) | the LLM executor flushed chunks | `attemptId`, `seq` |
| `step.started` / `step.ended` (signals) | a step's attempt started, or ended | `frameId` |

The run summary is ids, `processKind`, `processName`, status, depth and `turnsCompleted`. The
definition, input and output stay out, because they can be large and a
subscriber that needs them reads the run.

## The transports

**Postgres** (tables `event` and `event_delivery`). A publish is one statement. It inserts
into `event`, inserts an `event_delivery` row for every subscription whose
pattern matches, and `pg_notify`s `junction_event` with the new `seq:type`
pairs, for the groups. The same statement sends the events themselves on
`junction_event_body`, packed into as few notifications as fit, for broadcast
listeners: no pod reads back what it was just told. An event too big for a
notification goes as a reference, and only those are read from the log.
Fanning out at insert time means a delivery row exists the moment its
event does. A cursor over `seq` would skip a row whose sequence was taken
before a neighbour's but committed after it.

A group takes its rows with `FOR UPDATE SKIP LOCKED`, on a lease: taking pushes
`available_at` forward by the lease (60s), so a pod that dies mid-handler
lets it lapse and another pod takes the event. Success deletes the row.
Failure moves `available_at` to the retry time. The last failure marks the
row `dead` with `last_error`, which also keeps its event from being pruned:

```sql
SELECT d.subscription, e.type, e.payload, d.attempts, d.last_error
FROM event_delivery d JOIN event e ON e.seq = d.event_seq
WHERE d.status = 'dead';
-- replay one:
UPDATE event_delivery SET status = 'pending', attempts = 0, available_at = now() WHERE …;
```

Each pod holds one dedicated `LISTEN` connection, separate from the pool. A
notification kicks the groups it matters to and hands the announced rows to
local broadcast listeners. Signals travel inside a `junction_signal`
notification and never touch a table. Groups also poll every 2s, so a
dropped listener connection costs latency, not deliveries. Events nobody
owes anything to are pruned after 24 hours.

**RabbitMQ** has two topic exchanges, `<prefix>.events` (durable) and
`<prefix>.signals`. A group is a durable queue `<prefix>.<name>` bound to the
events exchange. Retries go to `<queue>.retry.<n>`, one queue per attempt
with a fixed TTL that dead-letters back into the main queue. That works
without the delayed-message plugin, and one TTL per queue avoids RabbitMQ's
expire-from-the-head problem. Exhausted messages land in `<queue>.dead`.
Broadcast is one exclusive auto-delete queue per pod, bound to both
exchanges. Publishes wait for broker confirms. The adapter reconnects with
backoff and rebuilds its consumers. Topics a group stops listing are not
unbound automatically; remove the binding on the broker.

**Redis** gives each group a stream of its own, `<prefix>:{bus}:group:<name>`,
trimmed to a day, and registers its topics in `<prefix>:{bus}:groups` when a
pod starts it. A publish goes onto the stream of each group whose topics
match, and onto none if no group's do; publishers read the registry at most
once a second. A failed event waits in the group's sorted set
`<prefix>:{bus}:backoff:<name>` until it is due, then goes onto the group's
retry stream, `<prefix>:{bus}:retry:<name>`, with its attempt number;
exhausted events land on `<prefix>:{bus}:dead:<name>`. A pod renews the
entries it holds and the others take any left unrenewed for 30 seconds.
Broadcast is Pub/Sub on a channel per event type
(`<prefix>:bus:event:<type>` for publishes, `<prefix>:bus:signal:<type>` for
signals) and one per pod for `signalTo`, `<prefix>:bus:pod:<id>`. A pod
pattern-subscribes to its listeners' topics only, so, as on RabbitMQ, it is
not sent run events nobody on it follows. A subscriber connection that drops
resyncs its broadcast listeners when it is back.

**Memory** is the same contract in one pod, for the suite and
`junction sim`. `settle()` waits for handlers and pending retries, and
`published` lists every event in order.

## Running it

```bash
docker compose --profile rabbitmq up -d --wait     # only for the rabbitmq transport
JUNCTION_EVENT_BUS=rabbitmq RABBITMQ_URL=amqp://guest:guest@localhost:5673 bun run dev
```

`test/event-bus/event-bus-contract.ts` is the contract every transport passes. It runs
against memory, Postgres and Redis in the default suite, and against
RabbitMQ when `TEST_RABBITMQ_URL` is set.

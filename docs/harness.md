# The harness

How junction runs agents and workflows durably, what it took from the ATC of
an earlier system, where it deliberately differs, and what is still to do.

## The idea in one paragraph

A **run** is a tree of **frames**. A frame is one durable step — a model call,
a tool dispatch, a workflow node — written down when it starts and when it
ends, under a key that is the same every time it is planned (`turn:3`,
`turn:3:dispatch`, `node:score[2]/relevance`). When a run needs something it cannot
produce itself it opens an **interrupt** — a tool result, an approval, a child
run, a person's answer, a timer, an external event, a batch settling — and
stops. Nothing stays live. The harness is one method, `advance(runId)`: lease
the run, read what is recorded, ask the run's **orchestrator** what comes next,
execute exactly that, record it, loop. Anything that resolves an interrupt asks
a **scheduler** to deliver another advance. A **sweeper** repairs the wakes
that were lost. That is the whole design, and every feature below is a
consequence of it rather than an addition to it.

```
POST /v1/runs ──▶ run row (queued) ──▶ scheduler.wake(run)
                                             │
            ┌────────────────────────────────▼─────────────────────────────┐
            │ advance(run)                                                 │
            │   lease run ───▶ load frames + interrupts ─▶ orchestrator.plan() │
            │     ├─ execute step(s): open frame by key → run → finish     │
            │     ├─ open interrupts → status waiting → release            │
            │     └─ complete / fail → resolve parent interrupt → wake it  │
            └───────────────────────────────────────────────────────────────┘
                                             ▲
   POST /v1/interrupts/{id}/resolve ─────────┘     sweeper ────┘
```

## Orchestrators and tools

A **process** is what can be run: an agent, a workflow or a single tool
(`ProcessKind`). The caller sends its definition with every start; junction
keeps no process table. A **run** is one execution of a process, and carries
its `processKind` and `processName`: a workflow's `name`, an agent's `name`,
a tool process's `tool.name`. One process has many runs, and
`GET /v1/runs?process=<name>&kind=<kind>` lists them. A child agent an `llm`
node starts is named `<workflow>.<nodeId>`. Names starting `junction.` are
junction's own and refused in a caller's definition: `junction.compact` is the
agent run `POST /v1/conversations/{id}/compact` starts.

Every run has an **orchestrator**, one per process kind and named after it,
that decides which step runs next (`application/orchestrators/`, the
contract in `domain/orchestrator.ts`). `AgentOrchestrator` runs `agent` runs:
the model decides, and the tool calls it returns are the next steps; with
`compact: 'now'` it plans one forced `agent.compact` step instead and completes.
`WorkflowOrchestrator` walks the graph. `ToolOrchestrator` runs one direct
tool.

A **tool** is anything an orchestrator can invoke, and `ToolDefinition` says
which kind with a required `type`:

- `direct`: the caller runs it. A `tool_call` interrupt it resolves.
- `agent`: a child `agent` run under a `sub_run`, resolved when it finishes.
- `workflow`: a child `workflow` run, the same way.

Both orchestrators hand tools to one `ToolInvoker` (`application/tool-invoker.ts`),
which opens the interrupts, records the tool-call ledger, puts an `approval`
in front when the policy says so, and starts the child. A model calls a tool
by name through the `tool.dispatch` step; a workflow through a `tool` node. So an
agent can call a workflow, a workflow can approve a sub-workflow, and a parked
node reads its result off the `tool_call` or `sub_run`, never the approval in
front of it.

### Approvals

A call that needs approval claims nothing until it is approved. The
dispatch step admits only the calls that need none; one that does is
opened with its claims recorded and no reservation, so a person taking a
night to decide holds no capacity. Approved, it gets a `tool.approved` step
of its own, planned by the harness beside retries (`approved:<interrupt
key>`): the step claims the call's resources through the gate, queueing
behind whoever waits on its keys, then hands the `tool_call` out (announced
as opened, which is what `runs.follow` runs a handler on) or starts the
child its `sub_run` stands for. A `tool_call` stays `awaitingApproval` until
then, and an approved child's `sub_run` is `awaitingAdmission`, so the
orchestrator waits on the call the whole time. A call with nothing to claim
goes out as it is approved.

Many approvals can be answered at once: `POST /v1/interrupts/approve` with
`ids`, or with `runId` (and `tools`) for every approval waiting under that
run's root. Every id is checked before any is answered, and each then goes
the way a single answer does. It answers what is waiting now and nothing
after; that is an override's job.

Which calls need approval can change while runs go on. An
`ApprovalOverride` (`{ allow?, require? }`, each `'*'` or tool names) is set
on a run's tree (`PUT /v1/runs/{id}/approvals`, the root's whatever run is
named) or on a conversation (`PUT /v1/conversations/{id}/approvals`, kept for
its runs after). For each call, the run's override decides, then the
conversation's, then the definition's `approval`; a named tool beats `'*'`
(`domain/approval.ts`). The overrides live on `run.approvals`, written to every
live run of the tree when one is set and copied from the root as a child
is inserted, so deciding a call reads only the run row the advance already
leased. Setting one costs the click: one statement down `parent_run_id`,
approvals waiting on a tool now allowed approved (`resolvedBy`
`junction:approval-override`), queued calls to a tool now required that no
worker has yet taken back behind an approval, and `run.approvals_changed`
for attached readers (an `approvals` event). Two races are closed where they
happen. The insert that writes a tool call reads the root's overrides
again, one key lookup, and a call now required goes behind an approval
holding nothing. And an advance approves any approval its run's overrides
now allow. What is left: a call the caller runs, a child already started,
or a push-delivered call written in the same moment as a `require`, goes
out under the rule it was dispatched with.

## The scheduler

Whatever delivers wakes sits behind one port, `ContinuationScheduler`:

```ts
interface ContinuationScheduler {
  wake(runId: string, options?: { delayMs?: number; dedupeKey?: string }): Promise<void>;
  drain(resourceKey: string, options?: { delayMs?: number; dedupeKey?: string }): Promise<void>;
  /** This pod takes no more wakes; the ones it is handling finish. */
  stopReceiving?(): Promise<void>;
}
```

A wake ends in one call to `Harness.advance`, which returns; a drain ends in
one call to `ResourceDrain.drain` (`docs/metering.md`). All an adapter
contributes is a delayed, at-least-once delivery of "advance run X". The
state is in Postgres and the sweeper repairs what a lost wake leaves behind.

`JUNCTION_SCHEDULER` picks the adapter:

- `local`: a timer in the pod. The test suite and a one-pod
  deployment. At most `JUNCTION_SCHEDULER_CONCURRENCY` advances (64) run at
  once. The rest wait in memory rather than all at once on the database
  pool, in arrival order within each `WakePriority`: a run the drain has
  just granted, then runs under way, then a run's first advance. Drains
  aren't counted and go first.
- `rabbitmq`: a persistent message per wake on `<prefix>.harness.wake`, a
  priority queue taken in the same order as `local`, acked
  only when the advance returns, so a wake a dead pod never acked goes to
  another one at once. Delays wait in fixed-TTL tier queues, and a repeated
  delayed wake is sent once across every pod (`wake_dedupe`).
- `redis`: the same on Redis Streams, one per priority under one consumer
  group, acked when the advance returns. Delays wait in a sorted set that
  every pod moves due wakes out of. A dead pod's unacked wakes go to another
  once they go 30 seconds unrenewed, rather than when its connection drops.
- `push`: every wake written to `scheduled_wake`, then sent as an HTTP
  request to `/v1/internal/wake` by a `WakeSender` (a broker or a pod
  over HTTP, a Lambda async invoke, a Cloud Task). Whatever is not sent at
  once goes out from a `WakeDispatcher`: always on, on the way out of
  requests, or from the sweep. For runtimes with no pod running between
  requests.

With `local`, `rabbitmq` and `redis` every pod runs the sweeper's timer and the
one holding the `sweep_lease` sweeps; with `push` the sweep comes from a
dispatcher or a cron. A new delivery mechanism is usually a `WakeSender`
rather than a scheduler: SQS would be one file. `docs/deployment.md` has
the choice from an operator's side, and `docs/runtimes.md` the setup on
each platform.

How many advances wakes make, whatever the scheduler: a wake for a run
another pod is advancing sets `wake_requested` on the row and returns
`busy`, and the holder sends one wake when it lets go, so any number during
an advance is one more advance. A resolution (a tool result, a sub-agent
finishing, an event) wakes its run at once, but only if it made an idle run
due. One that finds the run already due with no advance on it sends
nothing: a wake is coming, and the advance it starts sees this resolution too,
so results landing together are one advance. One that lands while an advance
holds the run leaves the wake to that advance, which wakes the run when it
lets go of it due. Timers and resource grants wake at once. The advance loop reloads the run each
iteration with `loadRunForPlanning`, frames without their input and
checkpoint, which only the step itself reads.

## When a pod goes away

A pod is one running API instance, with one id (`POD_ID`, `pod_…`) that its
leases, its liveness registration, its run watchers and its event bus all
go by. A lease runs out after a minute and a half, and the sweeper looks
every thirty seconds to a minute, so leases alone leave a dead pod's steps
stalled for up to two and a half minutes. Liveness makes it seconds.

- **Every frame write is fenced.** A frame records the pod running its
  attempt (`frame.leased_by`), and a finish, checkpoint or heartbeat lands
  only while that attempt by that pod is still the frame's
  (`FrameFence`). A pod that was cut off but carries on finds its writes
  refused and abandons the step (`FencedOut`); one that loses its run lease
  stops its loop.
- **Pods prove they are alive** through a `PodLiveness` adapter
  (`JUNCTION_LIVENESS`): a Postgres session advisory lock, an exclusive
  RabbitMQ queue (with `queue.deleted` pushed by the event exchange), a
  Redis key with a TTL, or `lease`, which is nothing beyond the leases. Each pod registers in the
  `pod` table with how it is checked, and asks after the others every two
  seconds (`PodLifecycle`).
- **A gone pod is reaped** (`Reaper`): each step it was running becomes a
  retry due now and gives back its rate-limit reservation, each run lease it
  held is dropped, and each of those runs is woken. Measured with `kill -9`
  on one of two servers, the steps ran again on the other within half a
  second.
- **A pod shutting down hands over.** On SIGTERM it stops taking wakes,
  lets running steps finish for `JUNCTION_SHUTDOWN_GRACE_MS`, hands the rest
  over as retries (`HandedOver`), releases its runs and deregisters.

The leases and the sweeper stay underneath, for a pod that is alive but
stuck, and for anything the adapter misses.

### History: what Restate used to do

Steps once ran as Restate handlers. Each guarantee that gave us moved into
the rows, and this is where each one went:

| was Restate                              | is now                                                   |
| ---------------------------------------- | -------------------------------------------------------- |
| journal of `ctx.run` entries             | `frame` rows keyed deterministically; `frame_run_key` is the dedupe |
| retrying an invocation whose connection dropped | pod liveness and the reaper; fenced frame writes (above) |
| virtual-object serialisation per run     | `run.leased_by` / `lease_until`, acquired with a conditional `UPDATE` |
| awakeables for allocation and parents    | `interrupt` rows; the parent is woken when the child finalises |
| durable promise for cancellation         | `run.cancel_requested_at`; checked at the loop head, and on the step heartbeat as a fallback |
| `ctx.sleep` for backoff and timers       | `frame.next_attempt_at`, `interrupt.due_at`, a delayed wake |
| workflow attach                          | `GET /v1/runs/{id}/events` for the run tree (runs, frames, interrupts, model output), read from the rows; `/stream` for one run's model output as AI SDK chunks; `GET /v1/vercel/chat/{chatId}/stream` for a chat |
| invocation kill on cancel                | a `run.cancel_requested` broadcast; the pod running the step aborts its `AbortController` |

The cost of this trade is honest: a wake can be lost between writing a row and
sending it. The sweeper exists for exactly that and runs every thirty seconds;
a run owed an advance is woken, a step whose lease
expired is turned into a retry, a due timer is fired. On the fast path the
sweeper finds nothing.

"Owed an advance" is kept on the row, so the sweeper reads two partial
indexes rather than looking at every active run: `next_wake_at` is set when
a run is created, when any of its interrupts is resolved (in the store, before
the wake is sent), when a cancel is asked for, when its pod is reaped, and
by parking (a timer, a retry, a lease to check on). Leasing a run clears it;
releasing keeps whichever is earlier of a stamp made during the advance and
the time it parked with. A run whose advance died is found by its lapsed
lease. Repairs run eight at a time; those that change their rows are taken in
batches until one comes back short, within the sweep lease, which is renewed
between stages.

What the sweeper forgets: settled reservations after 7 days, queue keys idle
for an hour (their fair-queue tags with them), and `stream_log` per
`JUNCTION_STREAM_RETENTION_MS`. The Postgres event bus drops dead letters after 7
days. Usage records are kept; finished UTC days are rolled up into
`usage_rollup` behind a watermark, and `GET /v1/usage` reads whole days from the
rollup and only its part days and today from the raw rows.

## What the requirements asked for, and where each lives

| # | requirement                 | where                                                                    | status |
| - | --------------------------- | ------------------------------------------------------------------------ | ------ |
| 1 | Checkpointed harness        | `application/harness.ts`, `frame`/`run` tables, `openFrame` idempotent on key | done |
| 2 | Interruptability            | `interrupt` table, `InterruptService`; `root_run_id` is the propagation   | done |
| 3 | Sub agents                  | an `agent` tool → child `agent` run under a `sub_run`; a `workflow` tool the same with a child workflow | done |
| 4 | Workflows, typed nodes      | `WorkflowDefinition` in blocks, references in CEL; `@junction/workflow` validates scope, cycles and types (`docs/workflows.md`) | done |
| 5 | Fan out + fan in            | `map` with a block body; references wait for what they read; multiple `sub_run`s in one turn; `run_group` + `wait_group` | done |
| 6 | Resource allocation         | `ResourceAdmission` over the `RateLimiterGate`, a fair drain per key, held reservations for tools and workflows (`docs/metering.md`) | done, but not spend limits |
| 7 | Error handling              | `classify-error.ts` extended with `HarnessError`; retryable → `retry_wait`, terminal → frame failed; model mistakes answered to the model | done |
| 8 | Model failover              | the `fallback` plugin, opted into per run: `plugins/domain/fallback.ts`, pure in what the frame's checkpoint recorded, plus a breaker shared across runs (`docs/plugins.md`) | done |
| 9 | Cancellation                | `RunService.cancel` cascades to children and broadcasts `run.cancel_requested`; every pod aborts its in-flight steps for the run. A whole group (`POST /v1/run-groups/{key}/cancel`) or tenant (`POST /v1/tenants/{id}/cancel`, the deployment's route) goes in one write through `RunControls.cancel` | done |
| 9a | Pausing                    | a pause on a tenant (the deployment's route: `POST /v1/tenants/{id}/pause`) or a group (`POST /v1/run-groups/{key}/pause`), kept where the fair queue is: a hash per tenant in Redis when `JUNCTION_STATE_STORE=redis`, a `run_pause` row otherwise, never both. Paused runs park at the loop head between steps, take nothing from the drain and hand no tool calls out; what is in flight finishes, and deadlines keep running. `resume` puts back the parked steps and queued calls and wakes every run. `paused` on a run's detail and a group's summary comes from the tenant's or group's pause (`RunControls`) | done |
| 10 | Retry run from step        | `RunService.replayFrom`: copies frames ≤ seq, forks the transcript        | done |
| 11 | Compaction                 | a `turn:N:compact` step before a turn that may pass the run's policy: summarize, truncate or clear tool results; policies stored per tenant (`docs/compaction.md`) | done |
| 12 | Memory management          | the caller's: a tool result is stored as the caller sends it, so a caller that wants a big result out of prompts sends a pointer, and runs the tool that reads it back | left to the caller |
| 13 | Large tool results         | the same; compaction's `clear_tool_results` is junction's only part in it | left to the caller |
| 14 | Documents                  | out of scope for the harness; a tool the caller runs                      | not started |
| 15 | Caching                    | opt-in with the `cache` plugin, scoped by run metadata, behind an `LlmCache` port (Postgres by default); a hit replays the turn's stream (`docs/llm-cache.md`) | done |

## Parity with the ATC

Read against the earlier system's ATC and the sagas around it.

| ATC                                             | here                                                     | note |
| ----------------------------------------------- | -------------------------------------------------------- | ---- |
| `Run` + `StackFrame` + `StackFrameEvent`        | `run` + `frame` + `frame_event`                          | frame identity is a key, not a journal position |
| `runInFrame` with root-frame reuse              | `openFrame` on a key; `reused` tells the harness to skip | |
| `durable()` / `cancellableDurable()`            | not needed: the frame *is* the durable unit              | |
| `withRetry` base-3 backoff, 10s/30s/90s         | `domain/retry.ts`, same numbers                          | |
| `selectModelIdForAttempt`, failover after 2     | the `fallback` plugin, the same two attempts by default, then a chain | |
| `incomplete()` sigil on tool output             | an `interrupt` row                                       | the unification the brief asked for |
| `requestToolApproval` / `isToolCallApproved`    | `approval` interrupt gating a `tool_call` interrupt      | one endpoint resolves both |
| ask-for-credentials pending action              | not ported, on purpose                                   | a tool's credentials are the caller's: it runs the tool |
| `RunInterruptedToolSaga` (chat + workflow)      | `InterruptService.resolve` for every kind                | the two hosts are one path |
| `AtcRunLifecycleResumeChatParent` saga + queue  | `Harness.finalize` → `resolveSubRun` → wake parent       | the lease replaces the resume queue |
| `AtcRunLifecycleToRunWorkflow` bridge           | the workflow orchestrator reads the `sub_run` resolution | no link table |
| `RunWorkflowSaga.getNextNodeIds`                | `WorkflowOrchestrator` over frames                       | |
| `RunWorkflowForEachSaga`, instance keys, barrier| `map`: index-keyed instances, output assembled from them  | |
| `WorkflowRunGroupSettledSaga` + dispatch sweep  | `run_group`, `settleGroupIfDone`, `wait_group`, stale-group sweep | |
| `cancelWorkflow` (durable promise) + stopChat   | `cancel_requested_at` + abort registry                   | |
| `retryRunKey`                                   | `replayFrom`                                             | finer: from a frame, not from the start |
| `AllocationManager` / allocator                 | `ResourceAdmission` + `ResourceDrain`; waiters are `resource` interrupts | fair across tenants, deep before wide within one |
| `extractObject` two-pass + reuse-if-valid       | `agent.extract` step; `parseIfValid` reuse in the orchestrator      | |
| single-pass structured output gating            | asked for on tool-less agents only; a model with `capabilities.structuredOutput: false` is not asked, and the `structured-output` plugin writes the JSON on another | |
| stream stall watchdog                           | `IDLE_TIMEOUT_MS` in `LlmExecutor`, classified retryable | |
| partial-message reconciliation on retry         | `checkpoint.messageId` → `abandonMessage`; a stream marks the retry with `data-junction-retry` | |
| tool-call JSON repair middleware                | not ported                                               | AI SDK v7's `repairToolCall` is the hook |
| ingot tool receipts                             | not ported, on purpose                                   | where a tool result is kept is the caller's business (see 12/13) |
| `ConversationRenderer`'s dynamic block (facts, skills, time, schema) | `context` on the definition, fixed for the run; a `context` plugin's endpoint answers per turn (`docs/plugins.md`) | spliced after compaction, never stored |
| in-memory runtime for autocomplete              | the local scheduler plus the memory adapters             | |

Deliberate differences:

- **Tools are the caller's.** The harness never executes a tool. A tool call
  is a `tool_call` interrupt, resolved through the API. The ATC's tools-v2 and
  its execution contexts have no counterpart here on purpose.
- **Org and user do not appear.** Every row carries `tenant_id` and nothing
  else about who. Actor identity is recorded on an interrupt's `resolved_by`.
- **The two fan-ins are one mechanism.** The ATC's low-level continuation
  fan-in and its user-facing group fan-in were separate; here both are
  interrupts (`sub_run`, `run_group`) resolved by the same `finalize`.
- **Chat is an agent run per turn.** `POST /v1/vercel/chat` takes what
  `useChat` posts, starts an agent run on the conversation, and streams it as
  one UI message. Tool outputs and approvals re-posted in the assistant
  message resolve the run's interrupts and the same run streams on. The
  conversation has no state machine of its own: its status is its active
  run's. Into a conversation with history, a request may only add: a
  posted message whose id is stored is ignored, a posted assistant message
  is ignored whatever its id (what the agent said is junction's record),
  and a new message placed before a stored one is `422
  conversation_diverged` with the stored ids in the body. So a client may
  post the whole history, as `useChat` does, or only the newest message,
  with `prepareSendMessagesRequest: ({ id, messages, body }) => ({ body: {
  ...body, id, messages: messages.slice(-1) } })` on its transport; the
  agent definition still goes on every post, since junction stores no
  process.
- **A chat stream can be picked up again.** `GET /v1/vercel/chat/{chatId}/stream`
  is where `useChat({ resume: true })` reconnects, after a page reload or a
  deploy that cut the connection. It is 204 when no run of the chat is going
  or the one that is waits on the caller; otherwise it rebuilds the run's
  message from its first turn out of the stream log and follows it live,
  which is what the AI SDK wants, since it replaces the message it has with
  what the resumed stream builds. A tool call already resolved is replayed
  as `providerExecuted` so `onToolCall` does not run it twice. Event ids are
  positions (`<frame>:<attempt step>:<seq>`), so a client that keeps what it
  had can send `Last-Event-ID`, on the GET or on a re-POST, and get only
  what follows.
- **A retried turn is marked, not merged.** When a pod goes away mid-turn
  the step is retried as a new attempt. A live stream closes the partial
  attempt's step with a `data-junction-retry` part (`{ frameId,
  abandonedAttemptId, attemptId, attempt }`) and streams the new attempt in a step
  of its own, so a client can hide the partial and the two never run
  together. A rebuilt message has only the attempt that counted.
  `/v1/runs/{id}/stream` sends the same part and carries on with the
  frame's new attempt.
- **A cancelled turn is kept, not abandoned.** The message a cancelled turn
  was streaming ends `cancelled`: as far as it got, with any call the model
  was still writing dropped and any call left unanswered closed with an
  error, so the next prompt on the conversation has a result for every call.
  Every prompt reads it, where it skips `abandoned`, a failed attempt that
  a retry replaced. The executor writes it as the stream stops; `finalize`
  does it from the last snapshot when no executor was left to (the turn's
  pod died), and closes the calls of a turn that finished but whose run did
  not. A cancelled run's stream ends with the AI SDK's `abort` chunk.

### Messages sent while a run goes

`POST /v1/conversations/{id}/messages` takes a user message whatever the
conversation's run is doing (`application/conversation-messages.ts`). It
lands in `conversation_inbox` under the conversation's next `inbox_seq`,
taken under the conversation row's lock, which is what orders sends, and
the mode decides which run reads it:

- `queue`, the default, raises the run's `queued_seq`. When that run
  completes, the next starts on the conversation, with the last run's
  definition, and its first turn reads everything waiting. A run that failed
  or was cancelled starts nothing; what waits is taken by whatever starts the
  next run, since a start reads `inbox_pending` off the conversation row it
  reads anyway.
- `steer` raises the run's `inbox_seq`. Before each turn the planner
  compares that with how far its `deliver` frames got (`turn:N:deliver`),
  both already in the state it reads, and a `deliver` step claims the
  messages and appends them. One sent during the last turn keeps the run
  going for one more.
- `now` sets the run's `follow_up_run_id`, a seq-derived id, and cancels
  it. The follow-up is started under that id as the run ends.

A run a message starts takes the last run's metadata as its caller set it
(without the `fromInbox` and `after` junction adds), so whatever reads
metadata, a cache plugin's scope among them, sees the same conversation
from run to run. A message's `plugins` go on the conversation row
(`conversation.plugins`) under the same lock, and each run a message starts
resolves its plugins from there when they are set, from its definition when
not (`docs/plugins.md`).

With nothing going, any mode starts a run. `finalize` starts the follow-up in
the transaction that ends the run, holding the conversation's lock as a send
does, whenever the run row it already has says one is owed. A send that
lands after that read shows on the row the end returns, and is started for
just after. Either a send finds the run ended and starts the next itself, or
`finalize` does, never both, and the derived ids make a repeat of either a
no-op. A run nobody sent to pays nothing: the three run columns are
unindexed and read off rows already loaded, and nothing on a step's path
reads the inbox. `/v1/vercel/chat` sends a new user message posted while a
run goes with the body's `mode`: `202` and no stream for `queue` and
`steer`, the follow-up streamed for `now`.

## Resource allocation

Built; `docs/metering.md` has the whole of it. From the harness's side: a
step with claims goes through `ResourceAdmission.admit` between `openFrame`
and `execute`. A refused step parks in `resource_wait` on a `resource`
interrupt with no due time, and the run waits like any other wait until a
drain grants it, takes the reservation on its behalf, and wakes it. A step
that hands its reservation to a tool call or a child returns `held`, and the
`ResourceLedger` settles it when the last interrupt holding it closes. A
workflow's own `resources` are taken by a `run:admit` frame before its first
node and released in `finalize`.

## What is not done, honestly

- **`stream_log` rewrites an attempt's whole row on each flush**, so a
  very long turn costs the square of its length in writes. Fine at the sizes
  seen so far; one row per flushed batch is the fix if long outputs show up.
  Retention is done: the sweeper drops a step's log once nothing has been
  written to it for `JUNCTION_STREAM_RETENTION_MS` (a day) and its run has
  finished. A run still going keeps every turn, since a chat
  reconnect rebuilds its message from them. A reader never sees the
  difference: `AttemptChunks` reads a turn from the log while it has it and
  rebuilds it from the assistant message in the transcript (or the turn's
  output, for a run with no conversation) once it has gone, with stable seqs
  so a `Last-Event-ID` into a rebuilt turn resumes. A rebuilt turn arrives in
  a few whole chunks rather than as it streamed. A reconnect with
  `Last-Event-ID` reads only the log after it.
- **A provider auth failure is terminal.** Nothing asks the caller for a
  credential mid-run.
- **`GET /v1/runs/{id}/interrupts` on a non-root run** reports that run's own
  open interrupts and the whole tree from the root; subtree scoping needs a
  path on the interrupt.
- **No webhooks.** The event bus carries run and interrupt events between
  pods; nothing outside junction subscribes to them yet. A webhook would be a
  `group` subscription; see `docs/event-bus.md`.
- **One chat reconnect duplicates.** If `useChat`'s last message has a tool
  call mid-input-stream when the connection drops, the AI SDK keeps that
  message on resume rather than rebuilding it, so the replayed text repeats.
- **The serverless runtimes are untried.** The push scheduler, its
  outbox and the internal routes are tested locally, `internal` pod and
  all, and the Lambda, Cloud Tasks and Knative senders against stubs. None
  has run on the real platform yet (`docs/runtimes.md`).
- **Receipts, large results, documents** — see 12 to 14 above: the caller's,
  by decision rather than by omission.

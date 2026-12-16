# Features

## Running things

|                          |                                                                                                                                          |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| **Agents**               | A model in a loop over tools, up to `maxTurns`, with a system prompt, settings and an optional `outputSchema` for structured output. |
| **Sub-agents**           | An `agent` tool starts a child agent run, a `workflow` tool a child workflow; several can start in one turn and the parent waits on all of them. |
| **Workflows**            | Blocks of typed nodes (`value`, `llm`, `tool`, `branch`, `map`, `repeat`, `guard`, `human_input`, `wait`, `wait_event`, `emit_event`, `dedupe`, `collect`, `wait_group`) wired by CEL references and validated for scope, cycles and types before they run (`workflows.md`). |
| **Fan out, fan in**      | `map` runs a block per item with a `concurrency` cap and `onItemError: 'skip'`; a run group gathers runs started apart and `wait_group` waits for it to settle. |
| **Collections**          | `collect` adds items to a named collection that flushes into a new run on a count, a cron or both, with `reduce` expressions over the items. |
| **Dedupe**               | One run per key per window gets through a `dedupe` node; the rest skip the block. |
| **Durable waits**        | A run can sleep until a time, wait for an event from `POST /v1/events` (with a `match` over its payload), or wait for a person's answer, each with a timeout, holding nothing while it waits. |

## Tools and approvals

|                          |                                                                                                                                          |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| **Caller-run tools**     | Junction never runs a tool. A tool call is an interrupt the caller resolves over the API, from an SDK handler, or by re-posting the tool output to `/v1/vercel/chat`. |
| **Tool workers**         | Tool calls on a queue go to workers elsewhere, by pull, RabbitMQ, Redis or Lambda, under a lease and a `maxConcurrency` (`tool-workers.md`). |
| **Approvals**            | A definition says which tools need one. An approved call claims capacity only once approved, so a person taking a night to decide holds none. |
| **Bulk approval**        | `POST /v1/interrupts/approve` answers a list of approvals, or every one waiting under a run's root. |
| **Approval overrides**   | `allow` and `require` set on a run tree or a conversation while runs go on: waiting approvals now allowed are approved, queued calls now required go back behind one. |
| **One resolve endpoint** | A tool result, an approval, a sub-run, a person's answer, a timer, an event, a run group and a capacity wait are all interrupts, resolved the same way. |

## Controlling runs

|                          |                                                                                                                                          |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| **Cancellation**         | Cancelling a run cascades to its children and every pod aborts its in-flight steps; a whole run group or tenant cancels in one write. A cancelled turn keeps what it streamed, with unanswered calls closed, so the next prompt is valid. |
| **Pausing**              | A tenant or a run group pauses: runs park between steps, take no capacity and hand out no tool calls, and `resume` puts them back. |
| **Replay**               | `POST /v1/runs/{id}/replay` re-runs from any frame, copying the frames before it and forking the transcript. |
| **Retries**              | A retryable failure waits 10s, 30s, 90s and goes again; a stream stall counts as one. A retried turn is marked with `data-junction-retry` so a client can hide the partial attempt. |
| **Model failover**       | The `fallback` plugin moves to the next model in a chain after two failed attempts, with a circuit breaker shared across runs. |
| **Crash recovery**       | Nothing is held between steps: a run resumes on any pod from its rows, and a sweeper repairs lost wakes. |

## Conversations and streaming

|                          |                                                                                                                                          |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| **Wire compatibility**   | A stock `useChat` frontend and any `ai`-package caller work with no client library, and an SDK agent is an AI SDK `Agent` (`/v1/vercel/chat`). |
| **Message queueing**     | A message sent while a run goes is queued for the next run (`queue`), delivered before the current run's next turn (`steer`), or cancels the run and starts a new one (`now`). A waiting message can be taken back. |
| **Resumable streams**    | `useChat({ resume: true })` reconnects to a running chat after a reload or a deploy, and `Last-Event-ID` gets only what it missed. |
| **Following a tree**     | `runs.attach` and `/v1/runs/{id}/events` follow a run and everything under it: child agents, their tool calls and approvals. `/v1/runs/{id}/stream` is one run's model output as a UI message stream. |
| **Compaction**           | Before a turn that would pass its policy, a conversation is summarized, truncated or has old tool results cleared; policies are per tenant and the originals are kept (`compaction.md`). |
| **Turn context**         | Context on the definition, or a `context` plugin endpoint asked each turn (signed request), spliced into the prompt and never stored (`context-callback.md`). |

## Models and plugins

|                          |                                                                                                                                          |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| **Model catalog**        | A list of supported models, deployments of them on Azure and Amazon Bedrock, and aliases (`models.md`). |
| **Caller models**        | A deployment on the `caller` provider: the turn opens a `model_call` interrupt and the caller makes the call with its own key, streaming the answer back (`caller-models.md`). |
| **Structured output**    | Asked of the model directly, or written by another model through the `structured-output` plugin when the chosen one can't. |
| **Plugins**              | Opted into per run: `fallback`, `routing`, `structured-output`, `context` and `cache` (`plugins.md`). |
| **Model call cache**     | The `cache` plugin, scoped by run metadata; a hit replays the turn's stream (`llm-cache.md`). |
| **BYOK**                 | Tenants bring their own credentials, sealed in a Postgres vault under a local key or AWS KMS. A per-tenant `keyMode` decides whether platform credit is ever spent on their behalf. |

## Operating it

|                          |                                                                                                                                          |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| **Fair metering**        | Rate limits (GCRA) over global resource keys, each under its owner, book model calls, tool calls and caller-declared resources a time to run, with a fair queue across tenants past each key's horizon (`metering.md`), and a usage ledger prices every call. |
| **Deploy-time config**   | One file, from disk, S3, SSM or Secrets Manager, can own every tenant, key, policy and credential (`deployment.md`). |
| **Runtimes**             | Kubernetes, ECS, Knative, Cloud Run and Lambda, with the scheduler, event bus and liveness each on Postgres, Redis or RabbitMQ (`runtimes.md`). |
| **Event bus**            | Run lifecycle events published after commit, for group or broadcast delivery (`event-bus.md`). |
| **Partitioning**         | Run tables partitioned by run, with a script that converts an existing database (`partitioning.md`). |
| **Observability**        | Prometheus metrics and OTLP traces under one name. |
| **API versioning**       | Stripe-style dated versions over one implementation. |
| **Console**              | A web app for chatting with agents and inspecting runs, frames and interrupts. |
| **Testing**              | A scriptable synthetic model, `junction sim` offline and `junction run` against a live service, and a load harness that fails on a percentile regression (`testing.md`). |

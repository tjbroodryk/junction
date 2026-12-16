# Testing the harness

Four layers, cheapest first. Each one proves something the one before cannot,
and none of them calls a real model: the synthetic provider is a first-class
`ModelInfo` that streams a scripted answer, so every layer measures junction
rather than a provider's afternoon.

| layer                         | needs                | proves                                                      | command |
| ----------------------------- | -------------------- | ----------------------------------------------------------- | ------- |
| unit, in memory               | bun                  | the state machine, orchestrators, interrupts, retry, failover | `bun test test/harness` |
| `junction sim`                | bun                  | the same plus the real AI SDK stream path, as a run you can watch | `bun run junction sim agent …` |
| `junction run` / `watch`      | Postgres, the API    | the HTTP surface, the Postgres adapters, a real scheduler   | `bun run junction run agent …` |
| k6                            | the above, k6        | throughput, time-to-interrupt and resume latency under contention | `bun run loadtest:k6` |

## Scripting the synthetic model

A synthetic model is scripted through its provider options, which the harness
passes untouched as `settings.providerOptions.synthetic`:

```json
{
  "ttftMs": 60,
  "tokensPerSecond": 400,
  "outputTokens": 48,
  "turns": [
    { "toolCalls": [{ "toolName": "read_file", "input": { "path": "README.md" } }], "finishReason": "tool-calls" },
    {}
  ]
}
```

`turns` is chosen by the number of assistant messages already in the prompt,
and the last entry repeats, so the script above is "call `read_file`, then
answer" however many turns the loop takes. `failWith: { status: 503, times: 2 }`
makes the next two calls of that script fail the way a provider outage does
(counted per API process), which is how a retry and a failover are exercised
on purpose; without `times` every call fails. `text: '{"score": 4}'` makes a
turn say exactly that, which is how a structured-output step gets JSON its
schema accepts; without it the synthetic model emits prose, the step fails
validation, and the retry policy backs off for minutes.

## `junction sim` — offline, one pod

No database, no network. The real orchestrators, executors, interrupt service and
AI SDK stream run on the in-memory adapters, and the CLI resolves what the run
asks for. Prints a timeline as it happens, then the frames, the interrupts and
the result.

```bash
# one turn, no tools
bun run junction sim agent --prompt "hello"

# the agent loop: call read_file on turn 1, answer on turn 2; the cli resolves the tool call
bun run junction sim agent --tools read_file --tool-calls read_file --transcript

# manual approval: see the approval interrupt, approve it yourself
bun run junction sim agent --tools send_email --tool-calls send_email --manual --interactive

# two sub-agents in one turn
bun run junction sim agent --agents researcher,writer --tool-calls researcher,writer

# retry then failover: the first attempt is a 503
bun run junction sim agent --fail-first 503 --model synthetic-fast

# structured output
bun run junction sim agent --output-schema '{"type":"object","properties":{"score":{"type":"number"}},"required":["score"]}' --tool-calls read_file --tools read_file

# the ticket-QA workflow from the requirements, or your own definition
bun run junction sim workflow
bun run junction sim workflow --workflow my-flow.json --input '{"channel":"email","text":"…"}'

# any definition, as a file
bun run junction sim agent --definition agent.json --input '{"prompt":"…"}'
```

Exit code is 0 for a completed run and 1 otherwise, so a `sim` line is a
usable smoke test in CI without Docker.

## `junction run` — against a live service

```bash
docker compose up -d --wait
cp apps/api/.env.example apps/api/.env
bun run dev

export JUNCTION_API_KEY=ck_live_admin.000…   # the service key, from .env
export JUNCTION_TENANT=me                     # any label; left out, `cli`. The first request creates it.

bun run junction run agent --tools read_file --tool-calls read_file   # starts, then watches and resolves
bun run junction run agent --manual --tools send_email --tool-calls send_email --interactive
bun run junction run workflow --group-key batch-1 --detach            # fire and forget; then:
bun run junction group batch-1 --close
bun run junction runs --status waiting
bun run junction show run_…                                         # frames, children, open interrupts
bun run junction stream run_…                                       # the SSE a browser reads
bun run junction resolve int_… --approve
bun run junction cancel run_…
bun run junction replay run_… --from 1
bun run junction emit ticket.closed --payload '{"by":"ana"}'
```

Two things worth trying by hand here that the unit tests cannot: kill the API
while `watch` shows a frame `running`, restart it, and watch the sweeper turn
the frame into a retry and the run finish; and start the same workflow from
two terminals with the same `--idempotency-key` and see one run.

## k6

Scripts live in `load/k6`. `lib.js` sends the service key and a tenant of
its own on every request, drives a run to completion by polling `GET /v1/runs/{id}` and
resolving interrupts through `POST /v1/interrupts/{id}/resolve`, and records:

- `junction_run_duration_ms` — start to terminal
- `junction_time_to_interrupt_ms` — start to the first open interrupt, which is what a chat user feels
- `junction_resume_latency_ms` — from resolving the last interrupt to the run moving again
- `junction_polls_per_run`, `junction_runs_completed`, `junction_runs_failed`, `junction_interrupts_resolved`

```bash
k6 run load/k6/smoke.js                                  # one of every shape, once
FALLBACK_PLUGIN=failover k6 run load/k6/smoke.js         # the flaky provider through a fallback plugin the deployment defines
bun run loadtest:k6                                      # mixed: chat + agents + batch, 10 VUs, 60s
VUS=50 DURATION=5m bun run loadtest:k6
BATCH_SIZE=500 k6 run load/k6/soak-batch.js              # a warehouse batch under one group key, then settle
SYNTHETIC_TTFT_MS=800 SYNTHETIC_TPS=40 bun run loadtest:k6   # a slow model
JUNCTION_URL=https://junction.example JUNCTION_API_KEY=… k6 run load/k6/mixed.js   # the install's service key
```

`mixed.js` fails on `junction_runs_failed > 0` and on interactive latency
regressing while the batch runs — the two numbers that say whether the
scheduler and the lease are doing their jobs. The scenarios are in
`scenarios.js`; adding one is a function that builds a definition and calls
`driveRun`. Workflow definitions there are in the current format (`nodes`,
`map`, `$expr`/`$tpl`, `inputSchema`): a definition the API refuses fails the
run's start, and `validateWorkflow` from `@junction/workflow` finds the same
problems without a server.

## What each layer cannot see

- The unit layer and `sim` do not touch Postgres. The Postgres store, the
  transcript and the ledgers are exercised only by the live layers.
- `sim` runs one pod, so the lease never contends. The live layers with
  `JUNCTION_SCHEDULER=rabbitmq` and two API replicas are where a
  double-advance would show, and `junction_runs_failed` is what would show it.
  Killing one replica mid-step (`kill -9`) is how to see a pod reaped: its
  steps run again on the other within a second, as attempt 2 with
  `lost_pod`.
- Nothing here measures a real provider. That is a feature until the day it is
  not; `MODEL=claude-haiku-5-5 k6 run load/k6/smoke.js` with a key in the
  environment is the one-line way to point the same scripts at one.

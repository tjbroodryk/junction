# Models the caller calls

Junction can leave the model call to you. A model deployment on the `caller`
provider has no credential in junction: when a turn runs on it, junction
writes a `model_call` interrupt holding what it would have sent the
provider, and your process makes the call with its own key, posts the
answer's chunks back as they stream, and resolves the interrupt with how the
call finished.

Everything around the call stays junction's: the transcript, compaction,
turn context, tool calls and approvals, retries, the fallback and cache
plugins, and the events and streams readers follow. A tenant using only
caller models needs nothing stored in junction beyond its name.

Both kinds work side by side. An install, and one tenant, can have models
junction calls and models the caller calls, and an agent picks one by id as
it always has.

## Setting it up

Register a deployment of a supported model on `caller`. What the model can
do, its window and its price are the supported model's, so compaction and
usage reports work as for any other deployment.

```http
PUT /v1/models/claude-mine
Junction-Tenant: acme
{ "model": "claude-sonnet-5", "provider": "caller" }
```

The platform can declare one for every tenant in the deployment config:

```yaml
platform:
  deployments:
    claude-mine: { model: claude-sonnet-5, provider: caller }
```

An agent, or a workflow's `llm` node, names it like any model:
`model: 'claude-mine'`.

## With the SDK

Give `agents.run`, `workflows.run` or `runs.follow` the AI SDK model to use
for each id. The SDK answers every `model_call` for those ids and leaves the
rest alone.

```ts
import { anthropic } from '@ai-sdk/anthropic';

const { output } = await acme.agents.run(triage, {
  prompt: 'Ticket 4812 says the export is empty.',
  models: { 'claude-mine': anthropic('claude-sonnet-5') },
});
```

`answerModelCall(interrupt, model, client, signal)` is the same thing for
one interrupt, for a process that finds its calls some other way.

## Over HTTP

A `model_call` arrives like any interrupt: on `GET /v1/runs/{id}/events`,
and in `GET /v1/runs/{id}/interrupts`.

```json
{
  "id": "int_…",
  "kind": "model_call",
  "status": "open",
  "payload": {
    "modelId": "claude-mine",
    "externalModelId": "claude-sonnet-5",
    "request": {
      "system": "You triage tickets.",
      "messages": [{ "id": "…", "role": "user", "parts": [{ "type": "text", "text": "…" }] }],
      "tools": [{ "name": "search_docs", "description": "…", "inputSchema": { "type": "object" } }],
      "settings": { "maxOutputTokens": 4096 }
    }
  }
}
```

`messages` are AI SDK UI messages, already compacted and with the turn's
context spliced in. `request.outputSchema`, when present, is a JSON Schema
the answer's text must be JSON for. `tools` are to be declared to the model
and not run: a
tool call in the answer goes back to junction, which hands it out as it
does for any model.

Post the answer as AI SDK UI message chunks, what `streamText(...)
.toUIMessageStream()` yields, in as many batches as you like:

```http
POST /v1/interrupts/int_…/chunks
{ "seq": 1, "chunks": [{ "type": "start" }, { "type": "start-step" }, { "type": "text-start", "id": "t" }] }
```

`seq` is the first chunk's place in the stream, from 1. A batch sent again
lands once, a batch that skips ahead is a 422, and up to 500 chunks go in
one post. Readers of the run see the chunks as they land.

Then resolve it:

```http
POST /v1/interrupts/int_…/resolve
{ "resolution": { "outcome": "success", "finishReason": "stop", "usage": { "inputTokens": 812, "outputTokens": 96 } } }
```

`usage` is what the provider counted; `reasoningTokens`,
`cacheReadInputTokens`, `cacheWriteInputTokens` and `providerModelId` are
optional. A call that failed is resolved with
`{ "outcome": "error", "errorText": "…", "retryable": true }`. Retryable,
the turn is tried again under junction's retry policy on a new
`model_call`; otherwise the turn fails with your error text.

## What to know

- **The step waits for you.** The turn stays `running` while you make the
  call, as it does while a provider streams, so the run is not `waiting`
  and one pod holds its lease until you resolve. A call you say nothing on
  for ten minutes, from when it opens or from your last chunk, is closed
  and the turn retried.
- **A call that closes is not reopened.** When an attempt ends without an
  answer (a cancel, a stall, the pod going away), its `model_call` is
  closed as `expired` and the next attempt opens another. Stop work on one
  when its interrupt event says it is no longer open; a resolve that
  arrives late answers `applied: false`.
- **The request is dropped once answered.** `payload.request` is null on a
  resolved call. The transcript has the turn.
- **Limits and usage.** The call is metered as the tenant's own: it books
  the tenant's rate limits for that model and lands in the usage ledger
  with the usage you report. No `platform::` capacity is drawn.
- **Compaction, routing and extraction call models too.** A compaction
  policy's summariser, a routing classifier or a structured-output model
  on the `caller` provider opens a `model_call` the same way.
- **Tool queues.** A `model_call` is resolved by whoever follows the run.
  It is not handed to workers on a tool queue.

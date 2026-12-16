# The context callback

What a `context` plugin's endpoint is sent and what it answers. The plugin
itself, its config and what a turn records are in `docs/plugins.md`.

## The request

Before each turn of a run that opted into the plugin, junction POSTs:

```
POST https://app.internal/junction/context
content-type: application/json
x-junction-signature: t=1792100000,v1=<hex HMAC-SHA256 of "<t>.<body>" with the plugin's secret>

{
  "tenantId": "acme", "runId": "run_…", "rootRunId": "run_…",
  "conversationId": "conv_…",
  "process": { "kind": "agent", "name": "analyst" },
  "turn": 3, "attempt": 1, "model": "claude-sonnet-5-5",
  "system": "…",                           // the definition's
  "tools": ["ingot_query", "write_table"], // the definition's, by name
  "metadata": { … },                       // the run's, as the caller set it
  "messages": [ … ]                        // the conversation as the model is about to see it
}
```

`messages` is the rendered view the turn is built from: compactions
applied, the block not yet in. `send.messages: none` leaves it out, for a
caller that keeps its own copy and goes by `metadata`; `{ recent: N }`
sends the last N. The routing step and the compaction check ask for the
same turn before it; one answer serves all three.

## The answer

`200` with a `TurnContext`, or `{}` / an empty body for a turn with no block:

```jsonc
{
  "system": "Address the user by name.",            // after the definition's system prompt
  "before": [{ "role": "user", "parts": [{ "type": "text", "text": "Facts: …" }] }],  // ahead of the newest user message
  "after":  [{ "role": "user", "parts": [{ "type": "text", "text": "Schema: …" }] }], // last
  "tools":  [{ "type": "direct", "name": "run_query", "inputSchema": { … } }]         // offered beside the definition's
}
```

Messages are `user` or `system`; ids are optional and replaced. Tools are
direct, and a name the definition already has is refused.

- A `5xx` or `429`, a timeout (`timeoutMs`, 2000 by default) or a
  connection that fails is a retryable failure of the turn, backed off
  under the turn's retry policy, as a provider outage is; with
  `onError: skip` the turn goes on without the block instead.
- Any other non-2xx, a body that is not JSON or not a `TurnContext`, or
  more than 512 KiB, fails the turn as terminal: retrying a caller bug does
  not help.

## The signature

`v1` is HMAC-SHA256 over `<t>.<body>` with the plugin's secret, hex
encoded, where `t` is the request's unix time in seconds and `body` the
raw bytes as sent. The caller checks `t` is within five minutes of its
clock and compares in constant time, over the raw body, before parsing
it. The secret lives in the deployment config (a `${…}` reference,
resolved at load) and nowhere else: not on a run, not in `GET
/v1/plugins`.

## A caller's endpoint

With `@junction/sdk`:

```ts
import { agent, contextHandler, skill, tools } from '@junction/sdk';

const sql = skill({
  name: 'sql',
  instructions: 'When the user asks about data, write SQL against the schema below.',
  tools: [tools.direct('run_query', { input: QuerySchema, execute: runQuery })],
});

// The agent runs the skills' tools when the model calls them; their definitions are offered per turn.
const analyst = agent({ name: 'analyst', model: 'claude-sonnet-5-5', plugins: ['app-context'], tools: [search], skills: [sql] });

// Mounted wherever the caller serves HTTP (a fetch-style handler).
app.post('/junction/context', contextHandler({
  secret: process.env.JUNCTION_CONTEXT_SECRET!,
  resolve: async (request) => {
    const chosen = pick(request.messages ?? [], [sql]);
    return {
      before: [factsFor(request.metadata.userId), ...chosen.map((s) => s.message())],
      after: [schemaFor(request.metadata.conversationId)],
      tools: chosen.flatMap((s) => s.definitions()),
    };
  },
}));
```

`contextHandler` verifies the signature (401 when it does not), parses the
request (400), calls `resolve`, and checks the answer is a `TurnContext`
before it goes back (500), so a mistake fails at the endpoint rather than
as a terminal error on the turn. A caller on another stack verifies with
`verifyCallbackRequest(secret, headers, rawBody)` and writes the rest.

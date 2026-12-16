# @junction/sdk

Build agents and workflows in TypeScript, submit them to junction, run
them, and resolve their tool calls. Schemas are zod, so inputs and outputs
are typed end to end. Everything the SDK produces is plain data, the JSON
the HTTP API takes. The SDK is a convenience over the API, not a second
contract.

```ts
import { z } from 'zod';
import { Junction, agent, tools, workflow, $ } from '@junction/sdk';

const service = new Junction({ apiKey: process.env.JUNCTION_API_KEY! });
const junction = service.tenant('acme');   // everything below is this tenant's
```

`apiKey` is the service key. `Junction` is the service: one key, every
tenant, and the only things on it are what a tool worker needs, since a
queue's calls come from any tenant. Everything tenant-shaped is on the
client `tenant(id)` returns, which sends `Junction-Tenant` on each request;
the first request naming a tenant creates it. A tenant client holds
nothing but the name, so make one per request rather than keeping one at
module scope: the tenant a request is for is then named at one place and
cannot be left out.

## Agents

An agent is a model that loops over its tools until it answers.

```ts
const searchDocs = tools.direct('search_docs', {
  input: z.object({ query: z.string() }),
  output: z.array(z.object({ id: z.string(), text: z.string() })),
  execute: async ({ query }) => docs.search(query),   // runs here, never on the server
});

const support = agent({
  name: 'support',                        // its runs' processName: GET /v1/runs?process=support
  model: 'claude-sonnet-5-5',
  system: 'You answer support questions from the docs.',
  tools: [searchDocs],
  output: z.object({ answer: z.string(), sources: z.array(z.string()) }),
  maxTurns: 8,
  compaction: { kind: 'named', name: 'default' },  // or { kind: 'policy', policy: { strategy: 'truncate' } }, or 'off'
  plugins: ['cache'],                     // the deployment's plugins, by name; see docs/plugins.md
});

const { output } = await junction.agents.run(support, { prompt: 'How do I export?' });
output.sources;  // string[]
```

An agent's `name` follows a workflow's rule: lower-case letters, digits,
`.`, `_` and `-`, and not starting `junction.`, which is reserved.

`agents.run` starts the run, resolves every tool call that has an `execute`
handler as it comes, and returns the answer: the parsed `output` when the
agent has a schema, else its final text. `agents.start` only starts it.

### As an AI SDK agent

`junction.agent(spec)` is the same agent behind the AI SDK's `Agent`
interface (`agent-v1`), so it goes where an AI SDK agent goes. Junction runs
the loop, durably, with sub-agents as child runs. Your handlers run in your
process as calls arrive, and what comes back is the AI SDK's own shape.

```ts
// app/api/chat/route.ts
const assistant = junction.agent(support);

export async function POST(req: Request) {
  const { id, messages } = await req.json();               // what useChat posts
  const result = await assistant.stream({ uiMessages: messages, chatId: id });
  return result.toUIMessageStreamResponse();
}

// or with the AI SDK's own helper
return createAgentUIStreamResponse({ agent: assistant, uiMessages: messages });

// or for text
const { text } = await assistant.generate({ prompt: 'How do I export?' });
```

The whole agent run is one assistant message, with a step per junction
turn. Tool outputs stream in as each call is resolved, and an approval
arrives as `tool-approval-request`, whose `approvalId` is the interrupt to
resolve. Only the chat run's own approvals arrive this way; for a
sub-agent's, see [A sub-agent's approval in a chat](#a-sub-agents-approval-in-a-chat).
`stream` resolves to a `JunctionStreamResult`, the AI SDK's stream result
(`textStream`, `fullStream`, `text`, `output`,
`pipeUIMessageStreamToResponse`) plus `runId` and `conversationId` for
`runs.attach`; `generate` to a `JunctionGenerateResult` the same way. Token
usage reads `undefined`; junction meters it.

`chatId` (or `conversationId`) keeps one conversation per chat. Without
either, each call is a fresh conversation, given the whole history, the way
`generateText` works. A browser can also post to `/v1/vercel/chat`
directly, since it speaks what `DefaultChatTransport` sends.

### Sub-agents

`tools.agent` turns an agent into a tool another agent, or a workflow, can
call. It runs as a child with its own conversation, and its tools' calls
are resolved by the same `run` or `runs.follow` as the parent's.

```ts
const researcher = agent({ name: 'researcher', model: 'claude-haiku-4-5', tools: [searchDocs] });

const lead = agent({
  name: 'lead',
  model: 'claude-sonnet-5-5',
  tools: [tools.agent('researcher', researcher, { description: 'Digs through the docs.' })],
});
```

Without `input`, a sub-agent takes `{ prompt }`. Give it an `input` schema
and a `prompt` template to shape its first message.

### Tool handlers

A handler gets the tool's input and `{ interrupt, signal }`. What it returns
is the result. What it throws is an error the model reads. Throw a
`ToolError` to send more:

```ts
execute: async (input) => {
  const response = await fetch(url);
  if (response.status === 429) {
    throw new ToolError('rate limited', {
      retry: { strategy: 'exponential', initialDelayMs: 2_000, retryAfterMs: 30_000 },
    });
  }
  return response.json();
},
```

`retry` has junction run the call again after the backoff instead of
telling the model. `usage` reports what the call used against the tool's
declared `resources`. A tool with no handler is left open for whoever
resolves it: a person, another process, `junction.interrupts.resolve`.

### Models you call yourself

A model deployed on the `caller` provider is called by your process, not by
junction. Pass the AI SDK model for each id as `models`, and `agents.run`,
`workflows.run` and `runs.follow` answer its `model_call` interrupts:
streaming your model, posting the chunks, resolving with the usage.

```ts
import { anthropic } from '@ai-sdk/anthropic';

await acme.agents.run(triage, {
  prompt: 'Ticket 4812 says the export is empty.',
  models: { 'claude-mine': anthropic('claude-sonnet-5') },
});
```

`docs/caller-models.md` has the setup and the HTTP shape.

## Workflows

See `docs/workflows.md` for the definition and the builder.

```ts
const triage = workflow('ticket-triage', { input: z.object({ text: z.string() }) }, (w) => {
  const label = w.llm('classify', { model: 'claude-sonnet-5-5', prompt: w.t`Classify: ${w.input.text}`, output: z.object({ label: z.string() }) });
  const docs = w.tool('docs', searchDocs, { query: w.input.text });
  return { label: label.output.label, docs: docs.output };
});

const { output } = await junction.workflows.run(triage, { input: { text: 'export 500s' } });
```

A workflow `llm` node runs as an agent, so it takes `tools`, `approval`,
`maxTurns`, `compaction`, `plugins`, `settings` and `context` like `agent()`
does. `workflows.run` resolves the tool calls of every tool the workflow
uses, in its nodes and in its `llm` nodes, when they have handlers.
`workflows.start` only starts it, and returns the run.

`runs.startMany` starts many runs of one workflow in a request, up to
`START_BATCH_MAX` (500): the definition is sent once, and each run has its
own input and idempotency key.

```ts
const { runs } = await junction.runs.startMany(triage, {
  runs: tickets.map((ticket) => ({ input: { text: ticket.text }, idempotencyKey: ticket.id })),
  groupKey: 'nightly',
});
```

## Following a run

`runs.attach` streams a run and everything under it (child agents,
sub-workflows) as it happens:

```ts
for await (const event of junction.runs.attach(runId)) {
  switch (event.type) {
    case 'run':       /* a run in the tree changed status */ break;
    case 'frame':     /* a frame started or finished: turn:2, node:classify */ break;
    case 'interrupt': /* a tool call, approval or question opened or was resolved */ break;
    case 'chunk':     /* model output as it streams, from any agent in the tree */ break;
    case 'approvals': /* the tree's approval overrides changed */ break;
    case 'ready':     /* the snapshot is complete */ break;
    case 'end':       /* the run finished; the stream ends here */ break;
  }
}
```

It opens with a snapshot of the tree as it stands, so attaching late misses
nothing. A dropped connection is reconnected from a fresh snapshot. Events
can therefore repeat, so apply them as state.

`runs.follow(id, { tools, onEvent })` follows a run to its end, resolving
the tool calls it has handlers for, and returns the finished run.
`runs.waitForEnd(id)` resolves nothing: it long-polls `GET /v1/runs/{id}/wait`
until the run ends, one read per change of status rather than one per step.
`agents.run` and `workflows.run` follow the run, except when it was started
with a `toolQueue` and no `onEvent`: then workers resolve every direct call,
and they wait for the end.

### Changing approvals while a run goes on

A definition's `approval` says which tools ask first when the run starts.
An override changes that from the next call on, for a run and everything
under it, or for every run on a conversation:

```ts
// "Approve all" while the run goes on. Waiting approvals it covers are approved now.
const { approved } = await junction.runs.approvals.set(runId, { allow: '*' });

// "Always allow search in this chat", kept for the messages after.
await junction.conversations.approvals.set(conversationId, { allow: ['search'] });

// "Ask me before everything from now on".
await junction.runs.approvals.set(runId, { require: '*' });

await junction.runs.approvals.clear(runId);

// Answer several waiting approvals at once, without changing what later calls do:
await junction.interrupts.approveMany({ ids: [first, second], approved: true });
await junction.interrupts.approveMany({ runId, tools: ['send_email'], approved: false, reason: 'not today' });
```

A run's override wins over its conversation's, which wins over the
definition; a tool named in a list wins over `'*'`. Through the chat route,
`body: { approvals: { conversation, run } }` sets them before the message's
run starts. Every attached reader gets an `approvals` event when one changes.

A call that needs approval holds none of its tool's resources while it
waits: once approved, it takes its place behind whoever is waiting on them,
and only then runs. Approving many at once lets them out at the tool's pace.

## Tool workers

A run started with `toolQueue` sends its direct tool calls to that queue
instead of to the caller; a tool's own `queue` wins over it. Workers in
processes of their own run them. See `docs/tool-workers.md`.

```ts
const charge = tools.direct('charge', { input: z.object({ amount: z.number() }), execute: async ({ amount }) => billing.charge(amount) });

// the caller: starts the run and waits for its end
await junction.workflows.run(checkout, { input, toolQueue: 'billing' });

// a worker, anywhere, for every tenant's calls on the queue
const worker = service.workers.serve({ queue: 'billing', tools: [charge], concurrency: 32 });
process.on('SIGTERM', () => void worker.stop());
```

The install decides how calls reach workers (`JUNCTION_TOOL_TRANSPORT`),
and there is a `serve*` for each. All take the client and `WorkerOptions`
(`queue`, `tools`, `concurrency`, `leaseMs`, `signal`, `onError`, `name`,
`resolveRetryMs`) and return a `ToolWorker` with `stop()` and `done`:

| Transport | Serve with |
| --- | --- |
| `pull` (default) | `service.workers.serve(options)`, plus `order` and `leaseWaitMs` |
| `rabbitmq` | `serveRabbitMq(service, { ...options, url, prefix? })` from `@junction/sdk/rabbitmq` |
| `redis` | `serveRedis(service, { ...options, redis, prefix?, claimIdleMs? })`, `redis` a `Redis` or `Cluster` you close from `@junction/sdk/redis` |
| `lambda` | `export const handler = service.workers.lambdaHandler({ tools, leaseMs?, name?, resolveRetryMs? })` |

All of them take the service client and every tenant's calls, each resolved
as its own tenant's. A pull worker on a tenant client
(`service.tenant('acme').workers.serve(options)`) leases that tenant's calls
alone. `amqplib` and `ioredis` are optional peer dependencies.
Underneath, `toolCalls.lease(body)` and `toolCalls.renew(interruptId)` are
the pull API a worker is built on, for one written by hand.

### A sub-agent's approval in a chat

The UI message stream that `useChat` reads shows only the chat's own run.
A sub-agent is one tool call in it, and that call stays pending until the
child finishes. If a tool inside the sub-agent needs approval, the
`tool-approval-request` never reaches `useChat`. The approval is still an
open interrupt under the chat's run, so `runs.attach` sees it, and you can
show it next to the sub-agent's tool call yourself.

The chat's run id comes back on the chat response as `x-junction-run-id`,
from both `toUIMessageStreamResponse()` and `/v1/vercel/chat`. Follow that
run and pick out the approvals that belong to runs under it:

```ts
import type { Interrupt } from '@junction/sdk';

// Approvals somewhere under the chat's run, each with the chat tool call it sits under.
async function* subAgentApprovals(chatRunId: string, signal?: AbortSignal): AsyncGenerator<{ approval: Interrupt; toolCallId: string | null }> {
  const parents = new Map<string, { runId: string | null; interruptId: string | null }>();
  const subRunToolCalls = new Map<string, string>();
  for await (const event of junction.runs.attach(chatRunId, { signal })) {
    if (event.type === 'run') parents.set(event.run.id, { runId: event.run.parentRunId, interruptId: event.run.parentInterruptId });
    if (event.type !== 'interrupt') continue;
    const interrupt = event.interrupt;
    if (interrupt.kind === 'sub_run') subRunToolCalls.set(interrupt.id, String(interrupt.payload.toolCallId));
    // The chat run's own approvals already reach useChat.
    if (interrupt.kind !== 'approval' || interrupt.runId === chatRunId) continue;
    yield { approval: interrupt, toolCallId: toolCallUnder(interrupt.runId) };
  }

  // Walk up to the sub-agent the chat called; its sub_run interrupt names the tool call.
  function toolCallUnder(runId: string): string | null {
    let parent = parents.get(runId);
    while (parent && parent.runId !== chatRunId) parent = parent.runId ? parents.get(parent.runId) : undefined;
    return (parent?.interruptId && subRunToolCalls.get(parent.interruptId)) ?? null;
  }
}
```

Every child run has `parentInterruptId`, which points at the `sub_run`
interrupt in its parent. That interrupt's `payload.toolCallId` is the tool
call the parent model made. The walk goes up from the run that asked for
approval to the child the chat run called directly, so it finds the right
tool part at any depth. The approval's own payload carries `toolName` and
`input` for the card.

The browser doesn't hold an API key, so run this on your server and pass
the results to the client however your app already does, for example over
an SSE route. Render each approval in the tool part whose `toolCallId`
matches, and resolve it through a route of your own:

```ts
await junction.interrupts.approve(approvalId, { approved: true });
```

The child wakes and carries on. When it finishes, its answer lands as the
sub-agent's tool output in the chat stream. Events repeat after a reconnect
and an approval comes through again once it's resolved, so key your state
by interrupt id and hide approvals whose `status` isn't `open`. To fetch
what's open without following the run, `runs.interrupts(chatRunId)` lists
every open interrupt under it, the `sub_run`s included. You'd then look up
each child with `runs.get` to find its parent.

## Conversations

A conversation is the history agent runs read and append to. Chat goes
through `junction.agent(spec)` or `/v1/vercel/chat`, which keep one per
chat id; an agent run started with a `conversationId` takes its turn in
that one. What's left here is reading and looking after them:

```ts
const conversation = await junction.conversations.get(id);   // status, activeRunId, outstandingToolCalls
const messages = await junction.conversations.messages(id);
await junction.conversations.cancel(id);                     // cancels the active run
```

### Sending a message while a run is going

`conversations.send` takes a message whatever the conversation's run is
doing. With nothing going, it starts a run of the agent that ran last.

```ts
await junction.conversations.send(id, 'then look at b.ts');                    // queue: after this run
await junction.conversations.send(id, 'mention the tests too', { mode: 'steer' }); // into this run's next turn
const { runId } = await junction.conversations.send(id, 'stop, do c instead', { mode: 'now' });
```

- `queue`, the default, waits for the run going. When that run completes,
  the next run starts and reads everything queued. After a run that failed
  or was cancelled, the queue waits for whatever starts the next run.
- `steer` is read by the run going, once the tool calls of its current turn
  are all answered. Sent during its last turn, it keeps the run going for
  one more.
- `now` cancels the run going and starts the next with this message, after
  anything queued before it. The cancelled turn keeps what it streamed, and
  its unanswered tool calls are answered with an error. What those tools had
  already done stays done.

`runId` is the run that will read the message. Until a run reads it, the
message is listed in `conversations.get(id).pendingMessages`, and
`conversations.unsend(id, message.id)` takes it back. `conversations.cancel(id,
reason, { drop: true })` deletes what is waiting as well as cancelling.

Through `/v1/vercel/chat`, a new user message posted while a run is going
is sent the same way, with the body's `mode`. `queue` and `steer` answer
`202` with no stream. `now` streams the run that takes the cancelled one's
place.

When a run fails with `context_overflow`, `conversations.compact(id)`
compacts now (see `docs/compaction.md`). If even that doesn't fit, it
answers 422 and the way on is a new conversation.

## The rest

- `interrupts.resolve(id, resolution)`, `interrupts.approve(id, { approved, reason })`
- `runs.get`, `runs.interrupts`, `runs.cancel` (the run, without its definition or input)
- `runs.list({ process?, kind?, status?, limit? })`: one process's runs by its name, newest first
- `runs.approvals.get`, `conversations.approvals.get`: the overrides in force
- `agents.start`, `workflows.start` and the `run`s take `StartOptions`: `conversationId`, `idempotencyKey`, `groupKey`, `priority` (0 to 9), `metadata`, `toolQueue`
- `conversations.create({ externalId?, system?, defaultModelId?, messages?, metadata? })`
- `workflows.validate`, and `spec.validate()` for the same problems without a request
- `compactionPolicies.put / get / list / delete`
- `policies.list / resolve(key) / put(policy) / delete(pattern)`: the tenant's rate-limit policies over resource keys, and the one a key lands on (`docs/metering.md`)
- `tools.workflow(spec)`: a workflow as a tool; `typesafe.noul / choice / score`: TypeSafe questions as output fields (`docs/models.md`)
- `skill`, `contextHandler`, `verifyCallbackRequest` (`docs/context-callback.md`); `credentialLookupHandler` for a credential lookup endpoint
- `toUiMessages(call)`: AI SDK model messages as UI messages, with stable ids

A non-2xx answer throws `JunctionError` with the status and code, and with
`problems` (JSON Pointers into the definition) for a 422 about one.

# Workflows: the definition and the SDK

Built. This replaced the workflow shape in `packages/shared/src/v1.ts`
(nodes, edges, `join`, `filter`, `for_each` with a body list) and covers the
node types an earlier workflow runner has, rethought from what both systems
taught us. The types are in `packages/shared`, the expression layer and
validator in `packages/workflow`, the orchestrator and node executors in
`apps/api/src/harness`, and the SDK in `packages/sdk`. "Where it landed",
at the end, lists what changed from the proposal while building it.

The premise: a user builds a workflow in code with the SDK, the SDK compiles
it to a JSON definition, and each run is started with the definition it
runs. Junction stores no definitions: what a caller has deployed, and which
version of it, is the caller's own business. The JSON is the contract; the SDK is one way to produce it, and a UI builder or another
language's SDK would be others.

## What we are designing against

From the earlier runner:

- **Two identities for a node.** References are meant to use node ids, but
  fan-in input is keyed by display name, and repair code exists on both server
  and client to rewrite references that used names.
- **Four path syntaxes.** Dot paths (for-each `itemsPath`), JSON Pointer,
  `nodeId/pointer`, and `{{/field}}` tokens that get unwrapped.
- **Implicit data.** Edges carry data, a node with several parents gets a
  record keyed by name, and tool-call merges upstream fields into its params
  automatically, with a growing list of exceptions. Agent nodes could not
  reference anything but their direct input, so a mapper node exists to work
  around it.
- **Loops bolted onto a flat graph.** A for-each body is one node, found by
  `childNodeId` plus an edge, with special cases in scheduling, input
  resolution and status rollup.
- **Branching by side effect.** Filter and debounce mark a step `Stopped` and
  downstream nodes are skipped. Edge conditions (`on: 'error'`) are written
  and never read.
- **No declared output.** The leaf with the highest step index is the output.
- **No versions.** Saving deletes and re-inserts every row, which forced the
  debounce and bucket tables to drop their foreign keys.
- **Loose reads.** Several node configs are untyped at the API and parsed
  again in the SDK.

And from junction's current shape: edges carry data and a multi-parent node
gets a record keyed by predecessor id, `filter` skips by propagation, `join`
exists only to collect, `for_each` names its body by id, and `{{/pointer}}`
templates are the only computation.

## Principles

1. **A node has one identity: its id.** Ids are chosen by the author, unique
   across the whole workflow, and stable across versions. Nothing refers to
   a display name. Unique across nested blocks, not just within one, so a
   reference never depends on which block it was written in.
2. **Data moves by reference, never by edge.** A node's arguments are
   expressions that name what they read: `input.ticket.text`,
   `nodes.classify.output.label`. The graph's dependencies are derived from
   those references. Nothing is merged in implicitly.
3. **One expression language** for arguments, conditions, templates, item
   lists and keys. No path syntaxes beside it.
4. **Control flow is structured.** Branches and loops own nested blocks of
   nodes, with lexical scoping. A loop body can be any number of nodes.
5. **Everything is typed with JSON Schema**: the workflow's input, every
   node's output, and the type of every expression, checked when the
   definition is submitted.
6. **A workflow declares its output.**
7. **A run carries its definition.** It is stored on the run and never
   changes under it, retries and resumes included. Junction keeps no
   registry of definitions beside the runs.
8. **Every node runs through the harness** as frames keyed by its path, so
   durability, retries, interrupts, cancellation and resources come for free.

## The definition

A workflow is a **block** with a name, an input schema and some policy. A
block is a list of nodes and an output expression. Branches and loops contain
blocks.

```ts
interface WorkflowDefinition {
  kind: 'workflow';                     // left off when the workflow is a tool's `workflow`
  schemaVersion: 1;
  name: string;                         // 'ticket-triage'; a label, and what dedupe keys on
  description?: string;
  inputSchema: JsonSchema;
  nodes: Node[];
  output: Value;                        // what the run returns
  outputSchema?: JsonSchema;            // types the output for a parent that calls this as a tool
  resources?: ResourceClaimSpec[];      // claimed before the first node; see docs/metering.md
  defaults?: NodePolicy;                // inherited by every node
  plugins?: string[];                   // opted into by every `llm` node that names none; see docs/plugins.md
}

interface Block {
  nodes: Node[];
  output: Value;
}

/** A literal, or JSON with expressions in it. */
type Value = JsonValue | { $expr: string } | { $tpl: string } | { [key: string]: Value } | Value[];
```

A `Value` is JSON in which any object of the form `{ "$expr": "…" }` is an
expression and `{ "$tpl": "…" }` is a string template. Everything else is a
literal. So arguments read the way they will arrive:

```json
{ "query": { "$expr": "input.ticket.text" }, "limit": 5 }
```

### Expressions

The proposal is [CEL](https://cel.dev), the Common Expression Language.
Expressions are side-effect free, always terminate, have a type checker, and
come with the list operations a mapper needs (`map`, `filter`, `exists`,
`all`, `size`). In scope:

| Name | What it is |
| --- | --- |
| `input` | the run's input |
| `nodes.<id>.output` | a completed node's output, for any node in this block or an enclosing one |
| `nodes.<id>.error` | `null`, or `{ kind, message }` for a node whose policy let it fail |
| the loop variable | the current item in a `map` body, named by `as`; `index` beside it |
| `iteration`, `previous` | in a `repeat` body and its `until`: the iteration, counting from 0, and the iteration before's output (named by `as`, default `previous`) |
| `run` | `{ id, startedAt, tenantId }` |

Junction adds a few functions: `groupBy(list, key)`, `coalesce(a, b)`,
`json(value)` and `sum(list)`, a double, which is the usual fan-in of a `map`
(`sum(nodes.each.output)`). `max(list)` and `min(list)` take numbers or
strings and are null for an empty list; `distinct(list)` keeps the first of
each value, compared as JSON, so `size(distinct(items.map(i, i.user)))`
counts users.

`==` is CEL's, so `5 == "5"` is false. For workflows converted from a runner
whose filters compare loosely, `looseEq(a, b)` treats a number and a numeric
string as equal by value, a boolean and its text as equal, and an object
or list as equal to its JSON; null is never equal. `looseCmp(a, b)` is -1,
0 or 1 over numbers, numeric strings and anything `Date.parse` reads, and
null otherwise, so `looseCmp(input.score, "3") == 1` is a loose
`greater-than`. `oneOf(value, list)` is `looseEq` against a list, a JSON
array in a string, or a comma-separated string. A missing field is still an
error before any of them sees it, so a converted filter reads
`has(input.x) && looseEq(input.x, "y")`.

There is no `now()`: an expression that needs a time reads
`run.startedAt`, which is the same on every replan.

A template is CEL inside `${…}`: `"Classify:\n${input.ticket.text}"`. A
template that is exactly one `${…}` keeps the value's type.

At submit the server parses every expression, collects the `nodes.<id>`
references (these are the dependency edges), and type-checks each one
against the schemas of what it reads. A reference to a node that is not in
scope, a cycle, or a type mismatch is a 422 with the path to the offending
value.

### Nodes

Every node shares one envelope:

```ts
interface NodeBase {
  id: string;                    // unique across the workflow
  type: NodeType;
  after?: string[];              // run after these even though nothing is read from them
  policy?: NodePolicy;
}

interface NodePolicy {
  retry?: RetryPolicy;
  /** For a node that parks (a tool, a person, an event): fail it after this long. */
  timeoutMs?: number;
  /** `fail` fails the block; `continue` records `nodes.<id>.error` and an output of null. */
  onError?: 'fail' | 'continue';
  resources?: ResourceClaimSpec[];
  /** For a tool node: an approval in front of it. */
  approval?: 'manual';
}
```

The node types:

| Type | Does | Config | Output |
| --- | --- | --- | --- |
| `value` | Evaluates a `Value` | `value`, `outputSchema?` | its type, or `outputSchema` |
| `llm` | A model, run as a child agent | `model`, `plugins?`, `system?`, `prompt`, `outputSchema?`, `settings?`, `tools?`, `approval?`, `maxTurns?`, `compaction?`, `context?` | text, or JSON matching `outputSchema` |
| `tool` | Invokes any tool: direct, agent or workflow | `tool`, `args` | the tool's `outputSchema` |
| `branch` | Runs the first case whose condition holds | `cases: [{ when, block }]`, `else?: Block` | the union of the case outputs; null when nothing matched and there is no `else` |
| `map` | Runs a block once per item | `items`, `as`, `block`, `concurrency?`, `onItemError?: 'fail' \| 'skip'` | the array of block outputs, in item order |
| `repeat` | Runs a block again until a condition holds | `block`, `until`, `maxIterations` (1–1000), `as?`, `initial?`, `intervalMs?`, `onMax?: 'fail' \| 'return'` | the last iteration's block output |
| `guard` | Ends its block early unless a condition holds | `when`, `otherwise?: Value` | none; the block's output becomes `otherwise`, or the block is marked skipped |
| `human_input` | Asks a person; the answer is the output | `prompt`, `outputSchema?` | the answer: `value` from the `{ value }` resolution |
| `wait` | Sleeps durably | `until`: `{ kind: 'after', ms }` or `{ kind: 'at', time }` (`time` an expression giving a time) | `{ firedAt }` |
| `wait_event` | Parks until an event arrives, from `POST /v1/events` or an `emit_event` node | `event`, `match?` (CEL over `event`, the payload) | the event payload |
| `emit_event` | Publishes an event | `event`, `payload?` | the payload |
| `dedupe` | Lets one run per key per window through | `key`, `window`, `timezone?` | none; a losing run's block is marked skipped |
| `collect` | Adds to a named collection that flushes into a new run | `collection`, `item` | none |
| `wait_group` | Waits for a run group to settle | `groupKey` | the group summary |

The `tool` node is where most of the work happens, and it is already built:
the `ToolInvoker` from the orchestrator refactor handles a direct tool as a
`tool_call` the caller resolves, and an agent or a workflow tool as a child
run. A human-completed tool in the earlier runner (`client/*`) is a direct tool here.

What the earlier runner has and where it went:

| earlier runner | here |
| --- | --- |
| `agent`, `ad-hoc-agent` | `tool` with an agent tool |
| `tool-call` | `tool` with a direct tool; params become explicit `args` |
| `run-workflow` | `tool` with a workflow tool |
| `mapper` | `value` |
| `filter` | `guard`, or a `branch` |
| `debounce` | `dedupe` |
| `bucket` | `collect` plus a collection; see below |
| `group-by` | `groupBy()` in an expression feeding a `map` |
| `for-each` | `map`, with a multi-node body |
| `emit-event` | `emit_event` |
| `complete-tool-call` | not needed: a chat's pending tool call is already an interrupt |

What junction has today and where it went: `transform` is `value`, `filter`
is `guard`, `join` disappears because references already wait for what they
read, `for_each` is `map`, `wait_group` stays as it is.

### Blocks, scope and keys

A branch case, an `else`, a map body and a repeat body are blocks. Node order in a block does not matter, with one exception: a `guard` (and a
`dedupe`, which is a guard on a key) gates every node listed after it in its
block, as if each of them had it in `after`. A block's nodes can read
the run input, their own block's nodes, and the nodes of enclosing blocks.
They cannot read into a sibling or a child block: anything leaving a block
goes through its `output`. So after a branch, downstream nodes read
`nodes.route.output`, never a node inside a case that may not have run.
That removes skip propagation: a node inside an untaken case is simply never
planned.

Frame keys are paths, which keeps every node's identity a function of the
definition and the recorded state:

```
node:classify
node:route/case:0/investigate    // the first case; an `else` block is node:route/else/…
node:score[3]/relevance          // index 3 of the map, deterministic on replay
node:poll/iteration:2:start      // a repeat's third iteration: its claim and its interval
node:poll/iteration:2/status     // a node in that iteration's block
node:poll/iteration:2:until      // whether until held after it
```

### Repeat

A `repeat` runs its block, checks `until`, and runs it again until `until`
holds, so the block always runs at least once. `until` is evaluated in the
block's scope: it reads the iteration's own nodes, `iteration` and
`previous`. Nodes after the repeat read `nodes.poll.output`, the last
iteration's output, never a node inside it.

```json
{
  "id": "poll", "type": "repeat", "maxIterations": 20, "intervalMs": 30000,
  "block": {
    "nodes": [{ "id": "status", "type": "tool", "tool": { "…": "export_status" }, "args": { "jobId": { "$expr": "nodes.start.output.jobId" } } }],
    "output": { "$expr": "nodes.status.output" }
  },
  "until": { "$expr": "nodes.status.output.state in ['done', 'failed']" },
  "policy": { "resources": [{ "key": "poll:export" }] }
}
```

- **`maxIterations` is required.** Out of iterations with `until` never
  holding, the node fails with `repeat_exhausted`, which `onError:
  'continue'` covers like any other failure. `onMax: 'return'` hands on the
  last output instead.
- **`previous`** (renamed with `as`) is the iteration before's output;
  `initial`, default null, on the first. It is how a refinement loop sees its
  last draft.
- **Pacing one loop:** `intervalMs` is the least time from one iteration's
  start to the next's. It is a durable timer, so a pause, a cancel or a pod
  dying between iterations behaves as it does for a `wait`.
- **Pacing every loop of a kind:** the node's `policy.resources` are claimed
  at each iteration's start rather than once for the node, so a rate-limit
  policy on `poll:export` paces every run's polling together, through the
  same booking and fair drain as everything else (`docs/metering.md`). The
  calls inside the block still book on their own keys.
- A guard in the block that stops an iteration makes its output null; `until`
  is still checked.

### Errors

A node with `onError: 'continue'` that fails records `nodes.<id>.error` and
an output of null, and its block carries on. Downstream expressions branch on
it: `nodes.docs.error == null ? nodes.docs.output : []`. With the default,
`fail`, the block fails and so does its enclosing node, up to the run. A map
with `onItemError: 'skip'` drops failed items from its output. Retries and
timeouts are per node and run before any of this.

### Collections

The earlier runner's bucket absorbs a step and later forks a new run of the downstream
branch, with a status (`Absorbed`) to explain it. Here that is a separate
resource: a **collection** has a flush policy (a count, a cron, or both) and
carries the workflow to start with the batch. A `collect` node only appends.
The flush starts an ordinary run of that workflow. No run is pruned, and no
step has a special status.

A flush on `maxItems` takes exactly that many, oldest first, and a burst
that leaves another full batch waiting flushes that one too. The cron and
`POST …/flush` take everything waiting; only the manual flush starts a run
with nothing in it. The run's input:

```json
{
  "collection": "orders",
  "items": [{ "total": 5, "user": "a" }, { "total": 7.5, "user": "b" }],
  "count": 2,
  "reduced": { "total": 12.5, "people": 2 },
  "window": { "from": "2026-10-14T10:05:00Z", "to": "2026-10-14T11:00:00Z", "flushedAt": "2026-10-14T11:00:00Z", "reason": "time" }
}
```

`window.from` is when the oldest item was appended. `reduced` is there when
the collection has `reduce`, named CEL expressions over `items`:
`{ "total": "sum(items.map(i, i.total))", "people": "size(distinct(items.map(i, i.user)))" }`.
They cover the earlier runner's bucket reducers (`count` is `size(items)`, `avg` is a
sum over a size, `first` is `items[0]`), and one that fails to evaluate is
null rather than holding the flush up.

Collections are declared with `PUT /v1/collections/{name}`, the workflow
inline; putting it again replaces it, and later flushes run the new one.
`dedupe` state is keyed by workflow name and node id, so it survives a
changed definition as long as the name and id stay, and every instance of a
map shares one holder per key.

A workflow tool carries its workflow inline too, as an agent tool carries
its agent.

### An example

```json
{
  "kind": "workflow",
  "schemaVersion": 1,
  "name": "ticket-triage",
  "inputSchema": {
    "type": "object",
    "properties": { "ticket": { "type": "object", "properties": { "text": { "type": "string" }, "channel": { "type": "string" } }, "required": ["text", "channel"] } },
    "required": ["ticket"]
  },
  "nodes": [
    { "id": "support", "type": "guard", "when": { "$expr": "input.ticket.channel in ['web', 'email']" } },
    {
      "id": "classify", "type": "llm", "model": "claude-sonnet-5-5",
      "prompt": { "$tpl": "Classify this ticket:\n${input.ticket.text}" },
      "outputSchema": { "type": "object", "properties": { "label": { "enum": ["bug", "billing", "other"] } }, "required": ["label"] }
    },
    {
      "id": "docs", "type": "tool",
      "tool": { "type": "direct", "name": "search_docs", "inputSchema": { "type": "object" }, "outputSchema": { "type": "array" } },
      "args": { "query": { "$expr": "input.ticket.text" } },
      "policy": { "onError": "continue" }
    },
    {
      "id": "score", "type": "map", "items": { "$expr": "nodes.docs.error == null ? nodes.docs.output : []" }, "as": "doc", "concurrency": 5,
      "block": {
        "nodes": [
          { "id": "relevance", "type": "llm", "model": "claude-haiku-5-5", "prompt": { "$tpl": "Is this relevant?\n${doc.text}" },
            "outputSchema": { "type": "object", "properties": { "score": { "type": "number" } }, "required": ["score"] } }
        ],
        "output": { "id": { "$expr": "doc.id" }, "score": { "$expr": "nodes.relevance.output.score" } }
      }
    },
    {
      "id": "route", "type": "branch",
      "cases": [
        { "when": { "$expr": "nodes.classify.output.label == 'bug'" },
          "block": { "nodes": [ { "id": "investigate", "type": "tool", "args": { "ticket": { "$expr": "input.ticket" } },
                                  "tool": { "type": "workflow", "name": "investigate-bug", "workflow": {
                                    "schemaVersion": 1, "name": "investigate-bug",
                                    "inputSchema": { "type": "object", "properties": { "ticket": { "type": "object", "properties": { "text": { "type": "string" } } } } },
                                    "nodes": [ { "id": "triage", "type": "llm", "model": "claude-haiku-5-5", "prompt": { "$tpl": "Where would this bug be?\n${input.ticket.text}" } } ],
                                    "output": { "$expr": "nodes.triage.output" } } } } ],
                     "output": { "$expr": "nodes.investigate.output" } } }
      ],
      "else": { "nodes": [], "output": { "handled": false } }
    }
  ],
  "output": {
    "label": { "$expr": "nodes.classify.output.label" },
    "relevant": { "$expr": "nodes.score.output.filter(d, d.score > 0.5)" },
    "route": { "$expr": "nodes.route.output" }
  }
}
```

`classify` and `docs` both read only `input`, so they run at once after the
guard. `score` waits for `docs`, `route` for `classify`, and the output for
all three.

## The SDK

A TypeScript package, `@junction/sdk`, whose job is to make the JSON above
pleasant and typed to write. Schemas are zod (v4, which emits JSON Schema
natively), so types are inferred end to end: a reference to
`classify.output.label` has the type `'bug' | 'billing' | 'other'`, and the
input to `junction.workflows.start` is checked against the workflow's input schema.

```ts
import { z } from 'zod';
import { Junction, workflow, tools, $ } from '@junction/sdk';

const searchDocs = tools.direct('search_docs', {
  input: z.object({ query: z.string() }),
  output: z.array(z.object({ id: z.string(), text: z.string() })),
});

const investigateBug = tools.workflow(investigateBugWorkflow);

export const ticketTriage = workflow('ticket-triage', {
  input: z.object({ ticket: z.object({ text: z.string(), channel: z.string() }) }),
}, (w) => {
  w.guard('support', $.in(w.input.ticket.channel, ['web', 'email']));

  const classify = w.llm('classify', {
    model: 'claude-sonnet-5-5',
    prompt: w.t`Classify this ticket:\n${w.input.ticket.text}`,
    output: z.object({ label: z.enum(['bug', 'billing', 'other']) }),
  });

  const docs = w.tool('docs', searchDocs, { query: w.input.ticket.text }, { onError: 'continue' });

  const score = w.map('score', $.ifElse($.isNull(docs.error), docs.output, []), { as: 'doc', concurrency: 5 }, (m, doc) => {
    const relevance = m.llm('relevance', {
      model: 'claude-haiku-5-5',
      prompt: m.t`Is this relevant?\n${doc.text}`,
      output: z.object({ score: z.number() }),
    });
    return { id: doc.id, score: relevance.output.score };
  });

  const route = w.branch('route', [
    [$.eq(classify.output.label, 'bug'), (b) => b.tool('investigate', investigateBug, { ticket: w.input.ticket }).output],
  ], { else: () => ({ handled: false }) });

  return {
    label: classify.output.label,
    relevant: $.filter(score.output, (d) => $.gt(d.score, 0.5)),
    route: route.output,
  };
});
```

And to run it:

```ts
const junction = new Junction({ apiKey: process.env.JUNCTION_API_KEY! }).tenant('acme');

// Start it with its definition, resolve the tool calls whose tools have an `execute` handler,
// and wait for the typed output.
const { output } = await junction.workflows.run(ticketTriage, {
  input: { ticket: { text: 'The export button 500s', channel: 'web' } }, // type-checked by zod
});

// Or follow the run tree as it happens: runs, steps, interrupts, model output.
const run = await junction.workflows.start(ticketTriage, { input });
for await (const event of junction.runs.attach(run.id)) { /* event.type: run | frame | interrupt | chunk | approvals | ready | end */ }
```

`packages/sdk/README.md` covers the rest of the SDK: agents, sub-agents,
conversations, tool handlers.

### How it works

- **References are proxies.** `w.input`, `classify.output` and `doc` are
  typed proxies; reading a property returns another reference. A reference
  compiles to CEL text: `nodes.classify.output.label`. No user code runs at
  run time, and nothing the SDK produces is more than data.
- **Operators are helpers**, because JavaScript cannot overload `==`:
  `$.eq`, `$.gt`, `$.and`, `$.not`, `$.in`, `$.isNull`, `$.ifElse`,
  `$.filter`, `$.map`, `$.size`, `$.groupBy`. Each compiles to CEL. For
  anything the helpers do not cover, `$.cel<T>('…')` takes CEL directly with
  a declared result type.
- **`w.t` is a tagged template** that compiles to `{ $tpl }`.
- **Block callbacks** (`map`, `repeat`, `branch` cases) receive a scoped builder. Its
  references compile against that block, and the value the callback returns
  becomes the block's `output`, which is how the type of `score.output` is
  the array of what the body returned.
- **A repeat's body calls `r.until(…)`** once, with the condition that ends
  it, written against the body's own nodes. Building a repeat whose body
  never calls it throws.

  ```ts
  const poll = w.repeat('poll', { maxIterations: 20, intervalMs: 30_000 }, (r, { iteration, previous }) => {
    const status = r.tool('status', exportStatus, { jobId: start.output.jobId });
    r.until($.in(status.output.state, ['done', 'failed']));
    return status.output;
  }, { resources: [{ key: 'poll:export' }] });
  // poll.output is typed as status's output; `previous` is untyped
  ```
- **Ids are explicit.** Every node takes its id as the first argument. The
  SDK could derive them, but explicit ids are what keep frame keys and
  `dedupe` state stable when someone reorders the code.
- **Validation runs locally first.** The SDK compiles to JSON and runs the
  same validator the server uses (shipped from `@junction/workflow`), so a bad
  reference fails in the editor or in CI, and the endpoint's 422 is the
  backstop.

### Tools in the SDK

```ts
tools.direct(name, { input, output?, description?, resources?, execute? })
tools.agent(name, agent({ name, model, system?, tools?, output?, maxTurns?, ... }), { input?, prompt? })
tools.workflow(ticketTriage)               // the compiled definition, inline
```

These produce the `ToolDefinition` union the API takes; `outputSchema` on a
direct tool is what types a tool node's output. `execute` is a handler that
stays with the caller: `workflows.run` and `runs.follow` run it when the tool
is called, and it is never sent to the server.

## Endpoints

| Method | Path | Does |
| --- | --- | --- |
| `POST` | `/v1/workflows/validate` | Every problem with a definition, without running it |
| `POST` | `/v1/runs` | `{ definition, input }` |
| `GET` | `/v1/runs?process={name}` | The workflow's runs, newest first; its `name` is their `processName` |
| `GET` | `/v1/runs/{id}/events` | The run tree as server-sent events: a snapshot, then every change, then `end` |
| `PUT` | `/v1/collections/{name}` | A collection's flush policy and the workflow it flushes into |

A 422 from validation lists every problem with a JSON Pointer into the
submitted definition: `/nodes/3/block/nodes/0/prompt: "nodes.dcos.output" reads nodes.dcos, and there is no node "dcos"`.

## How it maps onto the harness

- `WorkflowOrchestrator` walks blocks instead of edges. A node is runnable
  when everything it references, plus its `after`, is complete in scope.
  Independent nodes are returned together and run concurrently.
- A `branch` records which case it took in a cheap frame of its own, so the
  choice is visible in the run's frames and never recomputed differently.
- A `map` records its item count, then plans `[i]` instances up to
  `concurrency`; its output is assembled when the last instance's block
  completes.
- A `repeat` records its `initial`, then plans one iteration at a time: a
  `workflow.repeat_start` step carrying the node's claims (parked on a timer
  when `intervalMs` is not yet up), the block, and a `workflow.repeat_until`
  step recording whether `until` held. Each decision is a frame, so a replan
  walks the recorded iterations to the same place.
- `tool` nodes go through `ToolInvoker`. So does `llm`: it starts a child
  agent run, the way an agent tool does, so it has everything an agent run
  has (tools and the loop over them, approvals, structured output with the
  extract pass, failover, metering, compaction) with nothing reimplemented.
  The cost is a run and a conversation per node instance. The child's
  process name is `<workflow>.<nodeId>`, so `?process=triage.classify`
  finds every run of one node.
- The orchestrator evaluates a node's expressions when it plans the node,
  against outputs read from recorded frames, and hands the executor the
  resolved arguments. So a frame's input is exactly what the node consumed,
  and a replan computes the same values.

## What it took to build

All built. Most node types already existed as executors and moved onto the
definition; three were new.

| Node | From | Work |
| --- | --- | --- |
| `tool` | `wf.tool`, already on `ToolInvoker` | explicit `args`; `outputSchema` on direct tools |
| `llm` | `wf.llm` | the prompt is a template; later, a child agent run (see below) |
| `human_input`, `wait`, `wait_event`, `emit_event`, `wait_group` | the executors of the same names | arguments become values; `wait_event` gains `match` |
| `value` | `wf.transform` | evaluates any value |
| `guard` | `wf.filter`, `wf.skip` | ends its block instead of propagating skips |
| `map` | `wf.for_each`, `wf.for_each_join` | a block body; output assembled from the instances |
| `branch` | new | records the case it took |
| `dedupe` | new | a table of who holds each key, by workflow, node id, key and window |
| `collect` | new | collections with a flush policy and a flush scheduler |

`join` and `wf.skip` go. Underneath: the expression layer (in a package the
SDK shares, `@junction/workflow`), the orchestrator walking blocks, and
`packages/sdk`. Stored, versioned definitions were built and then removed:
a run brings its own definition, so junction holds no deploy state.

## Decided

- **CEL, through `@marcbachmann/cel-js`.** A spike checked what the proposal
  needs: macros (`map`, `filter`), ternaries and `in`, custom functions
  (`coalesce`, `groupBy`), type checking against declared schemas (a misspelt
  field, a type mismatch and a misspelt node are all caught, with the error
  pointing at the character), and an AST that is easy to walk for references.
  JSON numbers are doubles, which is how the CEL spec maps JSON, and the type
  checker sees JSON Schema numbers as doubles too, so what passes at submit is
  what runs: write `x + 1.0`, not `x + 1`. `index` is the one integer, since it
  indexes lists. Results leave with `BigInt` and `Map` converted back to JSON.
  MIT, no dependencies.

## Where it landed

What changed from the proposal while building it:

- **The harness asks the orchestrator before parking.** It used to park a run
  as soon as any interrupt was open, which suited the agent loop and would
  have stopped one workflow branch from running while another waited on a
  person. Now a run parks only when its orchestrator has nothing to run. A
  frame waiting for capacity is ready only once its own `resource` interrupt
  has resolved.
- **Arguments are evaluated by the orchestrator.** When it plans a node, it
  evaluates the node's values and the step carries the result, so a frame's
  input is exactly what the node consumed. An expression that fails then is
  recorded as the node's failure, `expression_failed`, so `onError: 'continue'`
  covers it.
- **Ids are unique across the whole workflow**, not per block, so a
  reference never depends on where it was written.
- **`policy.timeoutMs` applies to every node that parks**, tool calls
  included: the `tool_call` or `sub_run` expires and the node fails with
  `interrupt_expired`.
- **An agent tool with its own `prompt` template takes any input**; the
  `{ prompt }` default applies only without one. Its template is a `${…}`
  template with the tool input as `input`.
- **Workflow and collection routes are a tenant's**, like runs: they take
  `Junction-Tenant`.
- **`POST /v1/collections/{name}/flush`** flushes now, whatever the policy.
- **An `llm` node is a child agent run.** It started as one model call made
  inline, and now takes everything an agent definition does (`tools`,
  `approval`, `maxTurns`, `compaction`, `plugins`) and runs through the agent
  tool path, so nothing about agents is reimplemented for workflows.
- **Following a run is an event stream.** `runs.watch` polled the run's own
  status; `runs.attach` reads `GET /v1/runs/{id}/events`, which covers the
  whole tree, child agents included, and streams their model output.
- **SDK typing:** a block's output type comes from what its callback returns
  (`Out<V>`), a branch's is the union of its cases', and `$.eq` takes its type
  from the first argument, so comparing a label to a value it can never hold
  is a compile error. Macro variables are named by nesting depth (`_x0`), so
  the same workflow always compiles to the same JSON.

## Decisions to make

- **Where node outputs live.** Today they sit in the node frame's `output`.
  Large outputs (a map over thousands of documents) should go to a blob
  store with the frame holding a reference, the way `CONTRIBUTING.md`'s rule about
  frame outputs intends.
- **Triggers.** Cron, webhook, event and dataset triggers would have to
  carry the definition they start, as a collection does, since junction
  stores none. Not designed here; a caller's own scheduler calling
  `POST /v1/runs` covers most of it.

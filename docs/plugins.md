# Plugins

A plugin changes what a model call does without the definition spelling it
out: falls back to another model when one is down, routes a turn to a
cheaper one, has another model write the structured answer, asks the
caller's endpoint what each turn is sent beside the transcript, or answers
a call from an identical earlier one. A deployment
defines its plugins once, by name, and a run opts into the ones it wants:

```ts
agent({ name: 'support', model: 'claude-sonnet-5-5', plugins: ['failover', 'json'], output: z.object({ … }) })
```

The same `plugins` list goes on an agent definition, a workflow (for all its
`llm` nodes), a single `llm` node (in place of the workflow's), or a
`/v1/vercel/chat` body. A name the deployment does not define is a 422, and
a run takes one plugin of each kind. `GET /v1/plugins` lists what is
defined.

A message sent to a conversation (`POST /v1/conversations/{id}/messages`)
can carry `plugins` too. They are kept on the conversation, and every run
its messages start from then on opts into them in place of the
definition's; a run already going keeps its own. Another message's
`plugins` replaces them, and `null` goes back to the definition's.

## Defining them

In the deployment config, under `plugins:`. A config with no `tenants:`
section is enough; tenants then stay managed over the API
(`docs/deployment.md`):

```yaml
plugins:
  failover:
    kind: fallback
    models: [gpt-5, gemini-3-pro]
  roomy:
    kind: fallback
    models: [gemini-3-pro]
    on: [context_overflow]
  tiers:
    kind: routing
    rules:
      - { when: { tools: false, maxPromptTokens: 4000 }, model: claude-haiku-5-5 }
    classifier:
      model: jev
      models:
        claude-haiku-5-5: Short questions with a clear answer
        claude-sonnet-5-5: Anything needing reasoning, code, or a long document
      minConfidence: 0.7
  json:
    kind: structured-output
    model: gpt-5-mini
  app-context:
    kind: context
    url: https://app.internal/junction/context
    secret: ${aws-sm:junction/context-callback}
  cache:
    kind: cache
    ttlSeconds: 3600
    scopeFrom: [customerId]
```

They are read when the service starts. A run carries the definitions of the
plugins it named from the moment it starts, so a redeploy that changes a
plugin changes the runs started after it, not the ones under way.

## The rule they share

A run can be retried or resumed on another pod at any moment, so a plugin's
decision is recorded before it is acted on, and a retry reads the record
rather than deciding again. The fallback plugin records which model an
attempt used and how many attempts it has had on it on the frame's
checkpoint; the routing plugin's choice is a step of its own,
`turn:N:route`, whose output the turn reads.

## fallback

When a model fails, try the next one in `models`, after the model the turn
asked for.

- `on` says what moves a call on: `outage` (5xx, a dropped connection, an
  empty stream) and `rate_limit` by default, after `attemptsPerModel`
  attempts on a model (2). `context_overflow` moves on at once, to the next
  model with a bigger context window.
- A model the turn cannot use is passed over: one without tools when the
  turn offers tools, a structured-only model when the turn asks for no
  schema.
- A breaker shared across every run skips a model for `cooldownMs` once it
  has had `failures` outages inside `windowMs` (5, 60s, 120s by default; `breaker:
  false` turns it off). The hundredth run to meet a dead provider goes
  straight to the next model instead of spending two attempts finding out.
  A platform model's breaker is shared by every tenant; a tenant's own
  model's is that tenant's.
- The turn's retry budget is raised to cover the whole chain.

Without the plugin, a turn retries on its own model and nothing else.

## routing

Chooses the model for each turn in place of the one the definition names:

1. the first of `rules` whose conditions all hold (`maxPromptTokens`,
   `minPromptTokens`, `tools`, `outputSchema`);
2. else the `classifier`, asked which of `models` should answer, given the
   conversation and their descriptions. A decision model such as `jev`
   suits; with a TypeSafe classifier, a pick less confident than
   `minConfidence` keeps the definition's model;
3. else the definition's model.

A classifier that fails keeps the definition's model; routing never fails a
run. The decision (`from`, `to`, `reason`: `rule:<n>`, `classifier`,
`classifier:unsure`, `classifier:failed`) is on the route step, in
`GET /v1/runs/{id}/frames`. A classifier call is metered and priced like
any other. With `fallback` too, the routed model is the first in the chain.

## structured-output

When an agent or `llm` node asks for structured output, a turn's model is
asked for JSON matching the schema, and if what comes back does not
validate, an extract pass asks again. With this plugin, the extract pass
runs on its `model`. A model whose `capabilities.structuredOutput` is false
is not asked for a schema at all: it answers in its own words, and the
plugin's model reads the conversation and writes the JSON, which is checked
against the schema and becomes the answer. The original answer stays in the
transcript; the extract call is hidden there but metered.

## context

Asks the caller's endpoint, before each turn, what the turn is sent beside
the stored transcript: facts about the user, the time, a schema a tool may
have changed since the last turn, the skills this turn needs and their
tools. The answer is a `TurnContext` (`docs/context-callback.md` has the
request, the answer and a caller's endpoint): `before` goes ahead of the
newest user message, `after` last, `system` after the definition's, and
`tools` are offered beside the definition's. None of it is stored: not in
the conversation, not in the stream, never summarized or cleared by
compaction. A definition's own `context` is the same thing fixed for the
run's life; with both, the definition's comes first.

```yaml
plugins:
  app-context:
    kind: context
    url: https://app.internal/junction/context   # https, or http on localhost / .svc.cluster.local
    secret: ${aws-sm:junction/context-callback}  # signs each request; never on the wire, never on a run
    timeoutMs: 2000                              # default
    onError: fail                                # fail (retryable, default) | skip
    cacheKey: ignore                             # ignore (default) | include
    send:
      messages: all                              # all (default) | none | { recent: N }
```

- The request carries who is asking (tenant, run, conversation, process,
  turn, model, the definition's system and tool names, the run's
  `metadata`) and, per `send.messages`, the conversation as the model is
  about to see it. The caller decides from it.
- The turn, the routing step and the compaction check all ask for the
  same turn; one answer serves the three for fifteen seconds, in memory. A
  retry later, or on another pod, asks again and gets a fresher block.
- `onError: fail`: an endpoint that is down or slow fails the turn as a
  provider outage does, retried under the turn's policy. `skip`: the turn
  goes on without the block and its output says so. An answer a turn
  cannot take (not JSON, an assistant message, a tool named like one of
  the definition's, over 512 KiB) is terminal: a caller bug is not retried.
- `cacheKey: ignore` keeps the block out of the llm-cache key, as a block
  that changes every turn would make every call a miss. Tools are always
  in the key, and sit at the head of the provider's prompt, so an
  endpoint should keep a skill's tools on once it has offered them in a
  run.
- What the turn records is a digest (`context` on the turn's output: the
  source, the message count, tokens, a hash, the endpoint's time), plus
  the definitions of the endpoint's tools the model called, so `dispatch`
  hands out what the turn offered however the endpoint answers later. The
  content is the caller's and is never recorded.

## cache

A model call is answered from an identical earlier one: same model, system
prompt, messages as the model sees them, tools, settings, output schema, and
scope. The details, and what a hit does, are in `docs/llm-cache.md`.

```yaml
cache:
  kind: cache
  ttlSeconds: 3600         # how long a result may be reused; default a day
  scopeFrom: [customerId]  # run metadata keys; left out, shared across the tenant
```

- `scopeFrom` names keys of the metadata the run was started with. Runs
  share results only when their values for every key match, so a caller
  serving its own customers under one tenant keeps them apart. A result
  never crosses tenants, whatever the scope.
- The values are read off the root run when a run starts and kept on the
  run, so a sub-agent or a workflow's `llm` node shares its root's scope. A
  run a conversation message starts carries the metadata of the run before
  it, so it keeps the conversation's scope. A run whose metadata lacks one
  of the keys is not cached at all, rather than sharing with every other run
  that lacks it.
- The extract pass is cached too; routing's classifier call is not.

## Not yet

- **Tenant-defined plugins.** The registry resolves names per tenant
  already (`PluginRegistry.resolve(tenantId, …)`), for a tenant's own
  definitions to sit beside the install's.
- **Escalation and savings.** Routing that retries a weak answer on a
  stronger model, and a report of what routing saved against what the
  asked-for model would have cost.

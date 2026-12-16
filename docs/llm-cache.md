# The model call cache

A model turn can be answered from an identical earlier one. Opt-in: nothing
is cached unless the run names a `cache` plugin.

## Opting in

The deployment defines a `cache` plugin (`docs/plugins.md`), and a run names
it in `plugins` like any other: on an agent definition, a workflow or one of
its `llm` nodes, or a `/v1/vercel/chat` body.

```yaml
plugins:
  cache:
    kind: cache
    ttlSeconds: 3600         # default a day
    scopeFrom: [customerId]  # run metadata keys
```

Two calls match when everything the model would be sent is the same (the
model actually called, the system prompt, the messages as the model sees
them after compaction, the tools, the settings and the output schema) and so
is the scope. Message ids and metadata are left out, so two conversations
that say the same thing match. The key is a hash of canonical JSON, so a
tool schema written with its keys in another order is the same tool.

A result never crosses tenants: the tenant is a column beside the key, not
part of it. `scopeFrom` narrows sharing inside the tenant, for a caller
serving customers or users of its own: with `[customerId]`, runs started with
`metadata: { customerId: 'acme' }` share only with each other. The values are
read off the root run when a run starts, so a sub-agent or a workflow node
shares its root's scope; a run missing one of the keys is not cached. Left
out, a result is shared across the tenant.

## What a hit does

What's cached is the turn's stream, the chunks as the model sent them, plus
how it finished. A hit is streamed again down exactly the path a live call
takes, so the transcript, the stream readers, tool calls and structured output
behave the same; a turn that called tools replays its tool calls, and the
caller runs them again. The frame's output says `cached: true` with zero
usage. A hit claims no capacity, so it never waits in a resource queue.

Only turns that ended with `stop` or `tool-calls` are kept. A cache that
can't be read or written is a miss, never a failure.

## Where it's kept

Behind an `LlmCache` port: get, put with an expiry, and prune. Postgres
(the `llm_cache` table) is bound by default; an expired row reads as missing and
the sweeper deletes them in batches. Redis would implement the same three,
with its own expiry making `prune` a no-op.

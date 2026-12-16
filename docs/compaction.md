# Compaction

How a conversation stays inside its model's context window. A caller picks
how, with a policy; nothing is ever deleted, only what the model is sent
changes.

## Policies

```ts
{
  strategy: 'summarize' | 'truncate' | 'clear_tool_results',
  contextFraction?: number,  // compact once the prompt would fill this share of the window; 0.8
  maxTokens?: number,        // or once it would pass this many tokens, whichever is first
  keepRecent?: number,       // messages kept verbatim at the end; 6
  model?: string,            // summarize: who writes the summary; the run's model
  instructions?: string,     // summarize: added to the summarizer's brief
  maxSummaryTokens?: number, // summarize: 2 000
}
```

- `summarize`: a model writes a summary that stands in for everything before
  the kept messages. Its brief asks for goals, decisions, facts established
  (tool results included) and what is still open; `instructions` adds to it.
  It reads a digest, not the raw messages: text as written, and each tool
  call as its name, its input and its result clipped to a few hundred
  characters.
- `truncate`: those messages are dropped, with a one-line note that they
  were. No model call.
- `clear_tool_results`: the messages stay, but their tool outputs become a
  placeholder. Usually the bulk of a long agent transcript, and no model call.

## Choosing one

An agent definition's `compaction` is one of:

- `{ kind: "policy", policy: { strategy, … } }`, a policy written out;
- `{ kind: "named", name: "<name>" }`, a tenant's stored policy;
- `"off"`;
- left out: the tenant's policy named `default`, or else the platform's
  (summarize at 80% of the window, keep 6).

Stored policies are plain config, overwritten in place:
`PUT /v1/compaction-policies/{name}` with `{ policy }`, `GET` one or all,
`DELETE`. The SDK has `junction.compactionPolicies`. A tenant the deployment
config lists under `tenants:` has its policies there, under
`compactionPolicies`, and the `PUT` and `DELETE` answer 403
(`docs/deployment.md`).

The choice is resolved when the run starts and written onto the run's
definition, with its trigger worked out against the run's model as
`maxTokens`. Editing a stored policy changes runs started afterwards, never
one under way; a sub-agent's run resolves its own the same way.

## When it runs

Before a turn, the agent orchestrator plans a `turn:N:compact` step if the
prompt may pass the trigger. It can't see the transcript, so it estimates:
the previous turn's prompt and answer as the provider counted them, plus the
tool results that came back since. Before a run's first turn it has nothing
to go on (a chat turn may be continuing a long conversation), so it always
checks.

The step measures the prompt as the turn will send it (system, tools and the
messages with earlier compactions applied) and does nothing under the
trigger. Over it, it compacts everything but the last `keepRecent` messages,
and always keeps the newest. A summary is a model call like any other:
claimed through the resource gate, metered and settled. A compaction that
fails doesn't stop the turn. The prompt may still fit, and if not, the turn
fails on its own terms.

## What is stored

One hidden `system` message, `cmp_<frame>`, appended to the transcript:

```json
{ "metadata": { "hidden": true, "compaction": {
  "strategy": "summarize", "keptFromId": "msg_…", "compactedCount": 14,
  "tokensBefore": 162000, "summary": "Goal: …" } } }
```

A UI may show "earlier messages were summarized", or nothing. The prompt is
rendered by applying each marker, in order, to the view built so far, so a
second summary (written from a view that already began with the first)
replaces both. A retried step finds the marker its earlier attempt wrote.

The conversation row points at the latest `summarize` or `truncate` marker,
and a prompt is read from the message it kept onward: nothing before it can
reach the model, so a long chat that has been compacted isn't read whole on
every turn. If the marker or its kept message is later abandoned, the whole
transcript is read instead.

## When the model refuses the prompt anyway

A provider's "prompt is too long" fails the turn terminally with
`context_overflow`, and the message says how to recover. Junction doesn't
compact harder or cut history on its own beyond the run's policy: that's the
caller's decision. Recognising the error looks through the AI SDK's
`RetryError` to the provider's own, so an overflow is never retried as if it
were transient.

`POST /v1/conversations/{id}/compact` compacts now, whatever the size, with
`{ compaction?, model? }`: `{ kind: "policy", policy }` or `{ kind: "named", name }` (else the tenant's
`default`), and the summarizer when the policy names none (else the
conversation's model). It starts an agent run of `junction.compact` with
`compact: 'now'`, which plans one forced `agent.compact` step and completes with
its output, so the summary is claimed, metered and retried like any model
call. The call waits for it and answers
`{ conversationId, compacted, messageId, compactedCount, tokensBefore, tokensAfter }`.
A caller can start the same run itself: any agent definition with
`compact: 'now'`, started on `POST /v1/runs` with an existing
`conversationId` and no input.
It's a 409 while a run is in progress on the conversation, and a 422
`context_overflow` when there's nothing more to be done automatically:
either the messages being summarized are too long for the summarizer, or what
is kept is still more than the model takes. The way on is a new
conversation.

A `/v1/vercel/chat` body takes `compaction` too, laid over the agent's.

## Not done

- The token estimate is characters / 3.5, as everywhere else.

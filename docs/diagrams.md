# Diagrams

How a run moves, drawn. Mermaid, so GitHub renders them; `docs/harness.md`
has the prose. The colours and line rules are in [`docs/style.md`](style.md).

## The pieces and where the seams are

```mermaid
%%{init: {'theme':'base','fontFamily':'Gill Sans, Gill Sans MT, Johnston100, P22 Underground, Calibri, Trebuchet MS, sans-serif','themeVariables':{'fontFamily':'Gill Sans, Gill Sans MT, Johnston100, P22 Underground, Calibri, Trebuchet MS, sans-serif','background':'#FBFAF5','primaryColor':'#FFFFFF','primaryTextColor':'#0019A8','primaryBorderColor':'#000000','lineColor':'#0098D4','nodeBorder':'#000000','mainBkg':'#FFFFFF','secondaryColor':'#C9E6F5','tertiaryColor':'#FBFAF5','clusterBkg':'#F1F1EC','clusterBorder':'#A0A5A9','edgeLabelBackground':'#FBFAF5','actorBkg':'#FFFFFF','actorBorder':'#000000','actorTextColor':'#0019A8','actorLineColor':'#A0A5A9','signalColor':'#0098D4','signalTextColor':'#0098D4','loopTextColor':'#0098D4','labelBoxBkgColor':'#C9E6F5','labelBoxBorderColor':'#0098D4','labelTextColor':'#0019A8','noteBkgColor':'#C9E6F5','noteBorderColor':'#0098D4','noteTextColor':'#0019A8','sequenceNumberColor':'#FFFFFF'}}}%%
flowchart LR
  subgraph callers["callers"]
    http["HTTP /v1<br/>runs · interrupts · conversations"]
    cli["junction cli"]
    k6["k6"]
  end

  subgraph harness["harness (apps/api/src/harness)"]
    H["Harness.advance(runId)<br/>lease · plan · execute · record"]
    P["orchestrators<br/>agent · workflow · tool"]
    X["executors<br/>agent.* · tool.* · run.admit · workflow.*"]
    I["InterruptService<br/>open · resolve · propagate"]
    R["RunService<br/>start · cancel · replay · groups"]
    S["Sweeper"]
  end

  subgraph ports["ports"]
    ST[("HarnessStore")]
    TR[("TranscriptStore")]
    SC{{"ContinuationScheduler"}}
    MC{{"ModelCaller"}}
    RG{{"ResourceGate"}}
  end

  subgraph adapters["adapters"]
    PG["Postgres<br/>run · frame · interrupt · run_group<br/>conversation · message · stream_log"]
    MEM["in-memory<br/>(tests, junction sim)"]
    IP["local timer"]
    RMQ["RabbitMQ<br/>wake + delay queues"]
    RD["Redis<br/>wake streams + delay set"]
    PU["push<br/>outbox → HTTP · Lambda · Cloud Tasks"]
    AI["AI SDK → provider packs<br/>anthropic · openai · … · synthetic"]
    NG["RateLimiterGate<br/>+ resource_queue · fair drain"]
  end

  http & cli & k6 --> R & I
  R & I --> SC
  SC -.wake.-> H
  H --> P & X
  X --> I & MC & RG
  H & I & R & S --> ST
  X --> TR
  ST --> PG & MEM
  TR --> PG & MEM
  SC --> IP & RMQ & RD & PU
  MC --> AI
  RG --> NG
```

The dotted edge is the only thing a scheduler adapter does: deliver `wake`,
which becomes one call to `Harness.advance`. Everything on the left of it is
the same whichever adapter is bound.

## A run's life

```mermaid
%%{init: {'theme':'base','fontFamily':'Gill Sans, Gill Sans MT, Johnston100, P22 Underground, Calibri, Trebuchet MS, sans-serif','themeVariables':{'fontFamily':'Gill Sans, Gill Sans MT, Johnston100, P22 Underground, Calibri, Trebuchet MS, sans-serif','background':'#FBFAF5','primaryColor':'#FFFFFF','primaryTextColor':'#0019A8','primaryBorderColor':'#000000','lineColor':'#0098D4','nodeBorder':'#000000','mainBkg':'#FFFFFF','secondaryColor':'#C9E6F5','tertiaryColor':'#FBFAF5','clusterBkg':'#F1F1EC','clusterBorder':'#A0A5A9','edgeLabelBackground':'#FBFAF5','actorBkg':'#FFFFFF','actorBorder':'#000000','actorTextColor':'#0019A8','actorLineColor':'#A0A5A9','signalColor':'#0098D4','signalTextColor':'#0098D4','loopTextColor':'#0098D4','labelBoxBkgColor':'#C9E6F5','labelBoxBorderColor':'#0098D4','labelTextColor':'#0019A8','noteBkgColor':'#C9E6F5','noteBorderColor':'#0098D4','noteTextColor':'#0019A8','sequenceNumberColor':'#FFFFFF'}}}%%
stateDiagram-v2
  [*] --> queued: POST /v1/runs
  queued --> running: advance acquires the lease
  running --> waiting: a frame opened interrupts<br/>or a retry is scheduled
  waiting --> running: an interrupt resolves<br/>a timer fires<br/>a retry is due
  running --> completed: orchestrator says complete
  running --> failed: a frame failed terminally<br/>or the orchestrator refused
  running --> cancelled: cancel_requested_at set
  waiting --> cancelled: cancel_requested_at set
  completed --> [*]
  failed --> [*]
  cancelled --> [*]

  note right of waiting
    Nothing is live here.
    The row, its frames and its
    open interrupts are the state.
    Any pod can resume it.
  end note
```

## One advance

```mermaid
%%{init: {'theme':'base','fontFamily':'Gill Sans, Gill Sans MT, Johnston100, P22 Underground, Calibri, Trebuchet MS, sans-serif','themeVariables':{'fontFamily':'Gill Sans, Gill Sans MT, Johnston100, P22 Underground, Calibri, Trebuchet MS, sans-serif','background':'#FBFAF5','primaryColor':'#FFFFFF','primaryTextColor':'#0019A8','primaryBorderColor':'#000000','lineColor':'#0098D4','nodeBorder':'#000000','mainBkg':'#FFFFFF','secondaryColor':'#C9E6F5','tertiaryColor':'#FBFAF5','clusterBkg':'#F1F1EC','clusterBorder':'#A0A5A9','edgeLabelBackground':'#FBFAF5','actorBkg':'#FFFFFF','actorBorder':'#000000','actorTextColor':'#0019A8','actorLineColor':'#A0A5A9','signalColor':'#0098D4','signalTextColor':'#0098D4','loopTextColor':'#0098D4','labelBoxBkgColor':'#C9E6F5','labelBoxBorderColor':'#0098D4','labelTextColor':'#0019A8','noteBkgColor':'#C9E6F5','noteBorderColor':'#0098D4','noteTextColor':'#0019A8','sequenceNumberColor':'#FFFFFF'}}}%%
flowchart TD
  A["advance(runId)"] --> B{"acquire lease?"}
  B -- "no: another pod has it" --> B2["requestWake → holder loops once more"] --> Z
  B -- yes --> C["load run + frames + interrupts"]
  C --> D{"cancel requested?"}
  D -- yes --> D1["finalize cancelled<br/>cancel open interrupts, cascade to children"] --> Z
  D -- no --> E{"due timers / expired deadlines?"}
  E -- yes --> E1["resolve them"] --> C
  E -- no --> F{"anything open?"}
  F -- yes --> F1["status = waiting<br/>schedule wake at earliest due"] --> Z
  F -- no --> G{"retry due later?"}
  G -- yes --> G1["status = waiting<br/>schedule wake at next_attempt_at"] --> Z
  G -- no --> H["orchestrator.plan(state)"]
  H --> I{"plan"}
  I -- complete/fail --> J["finalize<br/>resolve parent sub_run → wake parent<br/>settle group"] --> Z
  I -- "execute steps" --> K["for each step, concurrently:<br/>openFrame(key) · executor · finishFrame"]
  K --> C
  Z["release lease<br/>(wake again if one arrived meanwhile)"]
```

## An agent turn with a tool the caller runs

```mermaid
%%{init: {'theme':'base','fontFamily':'Gill Sans, Gill Sans MT, Johnston100, P22 Underground, Calibri, Trebuchet MS, sans-serif','themeVariables':{'fontFamily':'Gill Sans, Gill Sans MT, Johnston100, P22 Underground, Calibri, Trebuchet MS, sans-serif','background':'#FBFAF5','primaryColor':'#FFFFFF','primaryTextColor':'#0019A8','primaryBorderColor':'#000000','lineColor':'#0098D4','nodeBorder':'#000000','mainBkg':'#FFFFFF','secondaryColor':'#C9E6F5','tertiaryColor':'#FBFAF5','clusterBkg':'#F1F1EC','clusterBorder':'#A0A5A9','edgeLabelBackground':'#FBFAF5','actorBkg':'#FFFFFF','actorBorder':'#000000','actorTextColor':'#0019A8','actorLineColor':'#A0A5A9','signalColor':'#0098D4','signalTextColor':'#0098D4','loopTextColor':'#0098D4','labelBoxBkgColor':'#C9E6F5','labelBoxBorderColor':'#0098D4','labelTextColor':'#0019A8','noteBkgColor':'#C9E6F5','noteBorderColor':'#0098D4','noteTextColor':'#0019A8','sequenceNumberColor':'#FFFFFF'}}}%%
sequenceDiagram
  autonumber
  participant C as caller
  participant API as HTTP
  participant SCH as scheduler
  participant H as harness
  participant M as model
  participant DB as store

  C->>API: POST /v1/runs {agent, tools:[read_file]}
  API->>DB: insert run (queued)
  API->>SCH: wake(run)
  SCH->>H: advance(run)
  H->>DB: acquire lease; load state
  H->>DB: openFrame turn:1 (running)
  H->>M: stream(messages, tools)
  M-->>H: text…, tool-input-available(read_file)
  H->>DB: assistant message; finishFrame turn:1 {finishReason: tool-calls}
  H->>DB: openFrame turn:1:dispatch
  H->>DB: interrupt tool_call:c1 (open); finishFrame dispatch
  H->>DB: run.status = waiting; release lease
  Note over C,DB: hours may pass; a deploy may roll; no pod holds anything
  C->>API: GET /v1/runs/{id}/interrupts → [tool_call c1]
  C->>API: POST /v1/interrupts/{c1}/resolve {outcome: success, output}
  API->>DB: write output into the assistant message's tool part; interrupt resolved
  API->>SCH: wake(run)
  SCH->>H: advance(run)
  H->>DB: load state: turn:1 ok, dispatch ok, nothing open
  H->>DB: openFrame turn:2
  H->>M: stream(messages incl. tool result)
  M-->>H: text, stop
  H->>DB: finishFrame turn:2; run completed
```

## A sub-agent needing an approval, seen from the root

```mermaid
%%{init: {'theme':'base','fontFamily':'Gill Sans, Gill Sans MT, Johnston100, P22 Underground, Calibri, Trebuchet MS, sans-serif','themeVariables':{'fontFamily':'Gill Sans, Gill Sans MT, Johnston100, P22 Underground, Calibri, Trebuchet MS, sans-serif','background':'#FBFAF5','primaryColor':'#FFFFFF','primaryTextColor':'#0019A8','primaryBorderColor':'#000000','lineColor':'#0098D4','nodeBorder':'#000000','mainBkg':'#FFFFFF','secondaryColor':'#C9E6F5','tertiaryColor':'#FBFAF5','clusterBkg':'#F1F1EC','clusterBorder':'#A0A5A9','edgeLabelBackground':'#FBFAF5','actorBkg':'#FFFFFF','actorBorder':'#000000','actorTextColor':'#0019A8','actorLineColor':'#A0A5A9','signalColor':'#0098D4','signalTextColor':'#0098D4','loopTextColor':'#0098D4','labelBoxBkgColor':'#C9E6F5','labelBoxBorderColor':'#0098D4','labelTextColor':'#0019A8','noteBkgColor':'#C9E6F5','noteBorderColor':'#0098D4','noteTextColor':'#0019A8','sequenceNumberColor':'#FFFFFF'}}}%%
sequenceDiagram
  autonumber
  participant P as parent run
  participant Ch as child run
  participant DB as store
  participant R as reviewer

  P->>DB: turn:1 → tool call "worker"; dispatch opens sub_run:c1 (payload.childRunId)
  P->>DB: child run inserted (parent_interrupt_id = sub_run:c1, root_run_id = P)
  P->>DB: status waiting
  Ch->>DB: turn:1 → tool call read_file; manual mode → approval + tool_call interrupts (root_run_id = P)
  Ch->>DB: status waiting
  R->>DB: GET /v1/runs/P/interrupts → [sub_run (P), approval (Ch), tool_call (Ch, awaiting approval)]
  R->>DB: POST /v1/interrupts/{approval}/resolve {approved: true}
  Note over Ch: child woken; tool.approved claims read_file's resources, then tool_call.awaitingApproval = false; still waiting on the tool result
  R->>DB: POST /v1/interrupts/{tool_call}/resolve {output}
  Ch->>DB: turn:2 → stop; child completed
  Ch->>DB: finalize: resolve sub_run:c1 with child output → written as P's tool result
  Ch->>P: wake(P)
  P->>DB: turn:2 with the result; completed
```

## A workflow fan-out

```mermaid
%%{init: {'theme':'base','fontFamily':'Gill Sans, Gill Sans MT, Johnston100, P22 Underground, Calibri, Trebuchet MS, sans-serif','themeVariables':{'fontFamily':'Gill Sans, Gill Sans MT, Johnston100, P22 Underground, Calibri, Trebuchet MS, sans-serif','background':'#FBFAF5','primaryColor':'#FFFFFF','primaryTextColor':'#0019A8','primaryBorderColor':'#000000','lineColor':'#0098D4','nodeBorder':'#000000','mainBkg':'#FFFFFF','secondaryColor':'#C9E6F5','tertiaryColor':'#FBFAF5','clusterBkg':'#F1F1EC','clusterBorder':'#A0A5A9','edgeLabelBackground':'#FBFAF5','actorBkg':'#FFFFFF','actorBorder':'#000000','actorTextColor':'#0019A8','actorLineColor':'#A0A5A9','signalColor':'#0098D4','signalTextColor':'#0098D4','loopTextColor':'#0098D4','labelBoxBkgColor':'#C9E6F5','labelBoxBorderColor':'#0098D4','labelTextColor':'#0019A8','noteBkgColor':'#C9E6F5','noteBorderColor':'#0098D4','noteTextColor':'#0019A8','sequenceNumberColor':'#FFFFFF'}}}%%
flowchart LR
  subgraph def["definition"]
    direction LR
    each["map each<br/>items: input.list · as: word"]
    subgraph body["block, per item"]
      shout["llm shout<br/>prompt: Shout ${word}"]
    end
    collect["value collect<br/>nodes.each.output"]
    each --> collect
  end
```

```mermaid
%%{init: {'theme':'base','fontFamily':'Gill Sans, Gill Sans MT, Johnston100, P22 Underground, Calibri, Trebuchet MS, sans-serif','themeVariables':{'fontFamily':'Gill Sans, Gill Sans MT, Johnston100, P22 Underground, Calibri, Trebuchet MS, sans-serif','background':'#FBFAF5','primaryColor':'#FFFFFF','primaryTextColor':'#0019A8','primaryBorderColor':'#000000','lineColor':'#0098D4','nodeBorder':'#000000','mainBkg':'#FFFFFF','secondaryColor':'#C9E6F5','tertiaryColor':'#FBFAF5','clusterBkg':'#F1F1EC','clusterBorder':'#A0A5A9','edgeLabelBackground':'#FBFAF5','actorBkg':'#FFFFFF','actorBorder':'#000000','actorTextColor':'#0019A8','actorLineColor':'#A0A5A9','signalColor':'#0098D4','signalTextColor':'#0098D4','loopTextColor':'#0098D4','labelBoxBkgColor':'#C9E6F5','labelBoxBorderColor':'#0098D4','labelTextColor':'#0019A8','noteBkgColor':'#C9E6F5','noteBorderColor':'#0098D4','noteTextColor':'#0019A8','sequenceNumberColor':'#FFFFFF'}}}%%
flowchart TD
  F1["frame node:each → map {items: [a, b, c]}"]
  F2a["frame node:each[0]/shout"]
  F2b["frame node:each[1]/shout"]
  F2c["frame node:each[2]/shout"]
  F4["frame node:collect → value [A, B, C]"]
  F1 --> F2a & F2b & F2c --> F4
```

Every box is a row keyed as written. The orchestrator plans `F2a..c` together
(the harness runs them concurrently, bounded by `concurrency`); the map's
output is assembled from the instances' block outputs, with no join frame,
and `collect` runs once every instance is done. A crash anywhere replans
from the rows and lands on the same next boxes.

## A retry and a fallback

With the `fallback` plugin opted into (`docs/plugins.md`).

```mermaid
%%{init: {'theme':'base','fontFamily':'Gill Sans, Gill Sans MT, Johnston100, P22 Underground, Calibri, Trebuchet MS, sans-serif','themeVariables':{'fontFamily':'Gill Sans, Gill Sans MT, Johnston100, P22 Underground, Calibri, Trebuchet MS, sans-serif','background':'#FBFAF5','primaryColor':'#FFFFFF','primaryTextColor':'#0019A8','primaryBorderColor':'#000000','lineColor':'#0098D4','nodeBorder':'#000000','mainBkg':'#FFFFFF','secondaryColor':'#C9E6F5','tertiaryColor':'#FBFAF5','clusterBkg':'#F1F1EC','clusterBorder':'#A0A5A9','edgeLabelBackground':'#FBFAF5','actorBkg':'#FFFFFF','actorBorder':'#000000','actorTextColor':'#0019A8','actorLineColor':'#A0A5A9','signalColor':'#0098D4','signalTextColor':'#0098D4','loopTextColor':'#0098D4','labelBoxBkgColor':'#C9E6F5','labelBoxBorderColor':'#0098D4','labelTextColor':'#0019A8','noteBkgColor':'#C9E6F5','noteBorderColor':'#0098D4','noteTextColor':'#0019A8','sequenceNumberColor':'#FFFFFF'}}}%%
sequenceDiagram
  participant H as harness
  participant DB as store
  participant A as primary provider
  participant B as fallback provider

  H->>DB: openFrame turn:1 (attempt 1)
  H->>A: stream
  A-->>H: 503
  H->>DB: finishFrame retry_wait, error=provider_unavailable, next_attempt_at=+10s
  Note over H: run waiting; wake scheduled for +10s
  H->>DB: openFrame turn:1 (attempt 2, error kept)
  H->>A: stream
  A-->>H: 503
  H->>DB: retry_wait, next_attempt_at=+30s
  H->>DB: openFrame turn:1 (attempt 3)
  Note over H: nextModel(checkpoint: 2 attempts on primary, last error = outage) → fallback
  H->>B: stream
  B-->>H: text, stop
  H->>DB: finishFrame completed
```

## Where metering plugs in

```mermaid
%%{init: {'theme':'base','fontFamily':'Gill Sans, Gill Sans MT, Johnston100, P22 Underground, Calibri, Trebuchet MS, sans-serif','themeVariables':{'fontFamily':'Gill Sans, Gill Sans MT, Johnston100, P22 Underground, Calibri, Trebuchet MS, sans-serif','background':'#FBFAF5','primaryColor':'#FFFFFF','primaryTextColor':'#0019A8','primaryBorderColor':'#000000','lineColor':'#0098D4','nodeBorder':'#000000','mainBkg':'#FFFFFF','secondaryColor':'#C9E6F5','tertiaryColor':'#FBFAF5','clusterBkg':'#F1F1EC','clusterBorder':'#A0A5A9','edgeLabelBackground':'#FBFAF5','actorBkg':'#FFFFFF','actorBorder':'#000000','actorTextColor':'#0019A8','actorLineColor':'#A0A5A9','signalColor':'#0098D4','signalTextColor':'#0098D4','loopTextColor':'#0098D4','labelBoxBkgColor':'#C9E6F5','labelBoxBorderColor':'#0098D4','labelTextColor':'#0019A8','noteBkgColor':'#C9E6F5','noteBorderColor':'#0098D4','noteTextColor':'#0019A8','sequenceNumberColor':'#FFFFFF'}}}%%
flowchart TD
  K["executeStep: openFrame"] --> Q{"anyone parked<br/>on these keys?"}
  Q -- yes --> W
  Q -- no --> G{"gate.acquire(claims)"}
  G -- granted --> X["executor runs"] --> H{"held?"}
  H -- no --> REL["settle(usage)<br/>drain the keys"]
  H -- "yes: tool call, child" --> L["interrupts carry the reservation<br/>last one to close settles"]
  G -- "parked(key, readyAt)" --> W["resource interrupt on the key's queue<br/>frame resource_wait · drain booked"]
  G -- impossible --> F["frame failed: limit_impossible"]
  W -.-> D["drain(key): lowest start tag across tenants,<br/>deep before wide within one;<br/>take for the waiter, resolve, wake"] -.-> K
```

See `docs/metering.md`.

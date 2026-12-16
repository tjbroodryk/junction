# Development

## Getting started

```bash
bun install
docker compose up -d --wait     # Postgres + Redis; migrations apply on first boot
cp apps/api/.env.example apps/api/.env
bun run dev                     # the API on :3002, the console on :5173
```

Every request carries the service key from `apps/api/.env`
(`JUNCTION_API_KEY`) and names its tenant. Tenants need no setting up: the
first request naming one creates it.

```bash
curl -s localhost:3002/v1/models \
  -H "authorization: Bearer $JUNCTION_API_KEY" \
  -H 'junction-tenant: local'
```

`bun run e2e` drives the whole product over HTTP the same way.
`docs/deployment.md` has the key, its rotation and the tenants.

## Ports

Two listeners per service process, and the second must never be reachable
from the internet.

| port | what                | notes                                                                         |
| ---- | ------------------- | ----------------------------------------------------------------------------- |
| 3002 | the product surface | `/v1`, guarded, versioned                                                     |
| 9465 | the scrape endpoint | Prometheus metrics — cluster only                                             |
| 5433 | Postgres            | off 5432 so it does not fight a local one                                     |
| 6380 | Redis               | the limits store, and any transport set to `redis`; off 6379 for the same reason |

`bun run obs:up` adds Jaeger (16686) and Prometheus (9090), and
`docker compose --profile rabbitmq up -d --wait` adds RabbitMQ (5673, UI
15673) for `JUNCTION_EVENT_BUS`, `JUNCTION_SCHEDULER` or
`JUNCTION_LIVENESS` set to `rabbitmq`. Each can be `redis` instead, on the
Redis already running, for an install of Postgres and Redis alone;
`docs/deployment.md` says what each does. Its tests run with `TEST_RABBITMQ_URL=amqp://guest:guest@localhost:5673`.

## The rules worth knowing before changing anything

- **A step's identity is its frame key, and the key is a function of recorded
  state.** `turn:3`, `turn:3:dispatch`, `node:score[2]/relevance`. An orchestrator that
  derived a key from anything else — the clock, a counter in memory — would
  plan a different step after a crash, and the unique index on `(run_id, key)`
  is the only thing standing between a retry and a second mutating call.
- **A frame output is an identifier or a counter, never a payload.** Message
  ids, positions, finish reasons, token counts. The message lives in the
  transcript, the tool result in the interrupt's resolution; an orchestrator reads
  every frame on every plan and must stay cheap.
- **Anything a run waits on is an interrupt row.** Not a column on the run,
  not a status on a message, not a suspended function. The harness reads the
  interrupt table to decide whether a run can move and reads nothing else for
  that question.
- **The scheduler is told, never trusted.** A wake is at-least-once and can be
  lost; the store is the truth and the sweeper repairs the gap. Code that
  would be wrong if a wake arrived twice, or never, is wrong.
- **A metric label is a closed set; a span attribute is anything.** Prometheus
  keeps one series per label combination for the whole retention window, so a
  tenant id or a resource key on a label is a slow leak. Both go on the span.
- **Tenant is an explicit parameter on every repository method — never
  ambient.** Not a preference: a run is advanced by whoever delivers its wake,
  not by the request that started it, so a request-scoped tenant provider
  would have no request to resolve one from.
- **Route access fails closed; rate-limit keys fail open.** Every route
  declares who it is for (`@RequireAccess`), and one that does not is
  refused, so an unlisted one is a mistake. A resource key is an open set the
  caller shares in defining, so an unlisted one is Tuesday.

## Checks

```bash
bun run typecheck && bun run lint && bun run test    # needs docker compose up
bun run e2e                                          # headless, over HTTP
bun run loadtest -- [--scenario <scenario.json>] [--baseline <baseline.json>]
```

The load run fails on a percentile regression against a baseline, so the
numbers can gate a release rather than being a thing somebody eyeballs. No
scenario or baseline is checked in yet; `{}` is a valid scenario.

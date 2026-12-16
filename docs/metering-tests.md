# Testing throughput and fairness

How we prove the metering in `docs/metering.md` does what it says: keeps every
key busy while anyone is waiting, shares a contended key fairly between
tenants, finishes backfills run by run, and never hands out more than a
policy allows. Three layers, cheapest first, the same split as
`docs/testing.md`. The first one is how the fair drain gets built.

## 1. A deterministic simulation

The in-memory harness (`memoryWorld`, `FakeClock`, the scripted model) plus
three pieces:

- **An in-memory limiter** with the same arithmetic as
  `rate-limit-store.sql.ts`: take, settle with decay, refund, report-only claims.
  The two cannot be allowed to drift, so one contract suite runs against
  both, the way `test/event-bus/event-bus-contract.ts` pins the bus transports.
- **A workload generator** in virtual time: tenants, arrival patterns
  (backfill, steady interactive, late arrival), steps per root run, prompt
  size, model latency, tool latency. An hour of traffic runs in about a
  second, and everything comes off one seed, so a failing run replays exactly.
- **A grant log**: one entry per grant with virtual time, tenant, root run,
  key, cost, and when the step parked.

A test reads like this:

```ts
const sim = limitsSim({
  seed: 7,
  keys: { 'platform::llm::anthropic::claude-sonnet-5-5::api-call': { capacity: 10, refillPerSec: 10 } },
});
sim.tenant('A').backfill({ roots: 1_000, stepsPerRoot: 3, modelLatencyMs: 2_000 });
sim.tenant('B').interactive({ ratePerSec: 1 });
sim.tenant('C').backfill({ roots: 50, startAtMs: 60_000 });

const log = await sim.run({ forMs: 600_000 });

expect(log.utilization(KEY)).toBeGreaterThan(0.95);
expect(log.jain({ whileBacklogged: ['A', 'C'] })).toBeGreaterThan(0.99);
expect(log.maxLag('A', 'C')).toBeLessThanOrEqual(log.maxCost(KEY));
expect(log.waitP95('B')).toBeLessThan(1_000);
```

### What it asserts

| Property | Measured as | Bound |
| --- | --- | --- |
| Throughput | capacity granted ÷ capacity the policy allowed, over the periods someone was waiting | ≥ 95% |
| Fairness | Jain's index over each tenant's service per unit of weight, in windows where all of them were waiting | ≥ 0.99 |
| Fairness, hard | the gap in weighted service between any two tenants that are both waiting | ≤ the larger request's cost ÷ weight of each, added: the start-time fair queuing bound for two flows |
| Isolation | tenant B's p95 wait with A's backlog at 10, then at 10 000 | unchanged within noise |
| Fair in the key's unit | A sends 10k-token prompts, B 500-token prompts, on a token key | equal tokens per second, not equal requests |
| Deep before wide | time to the first finished root; finished roots over time; roots in progress | first root after about one root's worth of steps; a steady completion rate; in progress ≈ grant rate × step latency |
| No starvation | the longest any parked step waited; a late tenant's first grant | bounded; within one round |
| Priority | an interactive step's wait behind a same-tenant backfill | about one grant |
| Conservation | charged in any window; parked steps at the end; reservations per frame attempt | ≤ capacity + refill × window; every one granted or cancelled; exactly one |

Each property also runs against a first-come-first-served drain, so a
regression shows up as the fair numbers drifting towards the naive ones
rather than as an unexplained threshold miss.

### Scenarios

- **Saturation.** One tenant, a backlog far beyond capacity. Utilization and
  the conservation bound.
- **Noisy neighbour.** A runs a 1 000-root backfill, B chats at one request
  a second, C arrives a minute in. B's wait, C's first grant, A and C's lag.
- **Unequal costs.** Large and small prompts on one token key.
- **Backfill.** 200 roots of 5 steps with 2 s model latency on a 10 a second
  key. The completion curve, against the same workload drained wide.
- **Debt and late usage.** A report-only tool that overspends, then recovers;
  late reports from calls that outlived a per-minute window do not lower
  throughput but appear in `used`.
- **Churn.** Runs cancelled while queued and while granted. No reservation
  left open, and the bucket full again after idling.
- **Weights.** Two tenants at weight 1 and 3 share 1 : 3.

### As built

`apps/api/test/limits/` (`sim.ts`, `fair-drain.test.ts`, `properties.test.ts`). `sim.ts` drives the real `ResourceAdmission`,
`ResourceDrain`, fair queue and memory store; only the loop that runs a
root's steps one after another stands in for the harness. The limiter is
`MemoryResourceGate`, held to `rate-limit-store.sql.ts` by
`test/limits/resource-gate-contract.ts`, which runs against the memory,
Postgres and Redis stores (`test/limits/memory-resource-gate.test.ts`,
`test/integration/postgres-resource-gate-contract.test.ts`,
`test/integration/redis-resource-gate-contract.test.ts`). Every scenario
above has a test, and `fair-drain.test.ts` pins the hand-checked orders from
the plan (A/B/C, the four-run backfill, interactive first, a waiter moved
to its tenant's own limit). The whole layer runs in about four seconds.

Two things it caught on the way:

- The SQL threw away the part-period already elapsed on every grant, so a
  key taken more often than its period never refilled. Fixed; the contract
  has a test for it.
- Several measurements counted grants a tenant took in the instant before
  anyone else had asked. The log orders events by sequence as well as time,
  so a stretch where both tenants wait starts at the second one's first
  request.

The A/B/C order comes out `AABABCAAAAA`, not the plan's illustrative
`ABABCAAAAAA`: A's first step finds the key free and takes it before anyone
queues, and that grant isn't charged to A's share.

## 2. Postgres with several pods

What memory cannot model is concurrency: several drains racing for one
queue row, takes locking the same key rows, a reservation replayed after a crash. Four
`Harness` instances share the test database for about 30 seconds of real
time on a fast key (50 a second), with the synthetic model.

No new instrumentation, because the tables already hold the history:

- `interrupt` rows of kind `resource`: the wait per step is
  `resolved_at − created_at`, with the tenant and root run beside it.
- `rate_limit_reservation`: `taken_at`, `tenant_id`, `charged`, `used`.

Fairness, utilization and conservation are SQL over those two tables, so
the same queries work against a load-test database afterwards.

The chaos cases live here: cancel while queued, kill a pod mid-drain (its
lease lapses and no waiter is lost), report usage after the window, and run
the drain with its notification path disabled so the timed wake and the
sweeper have to carry it.

## 3. The load test against a running service

`bun run loadtest` with a baseline, against real latency, RabbitMQ and
several pods. Its scenarios already have tight and loose tenants, which is
the noisy-neighbour shape. It needs:

- a queue-wait phase beside `ttft` and `time_to_interrupt`;
- the step 7 metrics: wait time and queue depth by owner kind, drain duration;
- a check that the provider returns almost no 429s, since the `platform::`
  keys are meant to mirror its limits so junction queues before the provider
  has to refuse.

Releases gate on the percentiles, as they do today.

The load generator sets each tenant's policies as the operator would, with
`PUT /v1/policies` under each tenant's header and the service key, writing
patterns under the tenant (junction adds the `<tenant id>::`).

## Order

Layer 1 is built. Layer 2 next; the drain lease is covered on its own by
`test/harness/resource-queue-store-contract.ts` (run against the Postgres,
Redis and memory queue stores) and `test/harness/drain-lease.test.ts`, and
`test/integration/postgres-resource-queue-store.test.ts` covers the store's
queries, not several pods draining at once. Layer 3 can start: the step 7
metrics exist.

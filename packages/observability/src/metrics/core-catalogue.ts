import { Buckets } from './buckets.js';
import { defineGauge, defineHistogram } from './metric.js';

/**
 * The metrics this package writes itself.
 *
 * The split from an application's own catalogue is by *ownership*, not by
 * subject: everything here is recorded by code inside this package — the
 * `observe` helpers, the HTTP middleware, the transaction wrapper — so an app
 * that never declares a metric of its own still gets all of it. An app spreads
 * this into its own catalogue and adds what it measures:
 *
 * ```ts
 * export const Metrics = { ...CoreMetrics, StepDuration: defineHistogram({ … }) };
 * ```
 *
 * The naming rules live in `audit.ts` and are applied to every catalogue,
 * this one included, by a four-line test. Rules enforced in one catalogue are
 * rules that are not enforced.
 */
export const CoreMetrics = {
  /**
   * The general-purpose duration histogram, and the target of every
   * `observe()` call and every `@Observed` method that does not name its own.
   *
   * `op` is a code constant — `junction.build_prompt`, `limiter.take` — so the
   * cardinality is the number of instrumented call sites, which is a number
   * that grows with the codebase rather than with traffic. Anything varying
   * per request goes on the span instead.
   */
  Operation: defineHistogram({
    name: 'junction_operation_duration_seconds',
    help: 'Duration of an instrumented operation, by its declared name.',
    labels: ['op', 'outcome'],
    buckets: Buckets.Internal,
  }),

  /**
   * Somebody else's service, measured at our edge of it.
   *
   * One metric for every external call in the estate is what makes "is it us
   * or is it Anthropic" a question with an answer. `operation` is a code
   * constant, never a URL — one series per endpoint, not one per resource.
   */
  UpstreamDuration: defineHistogram({
    name: 'junction_upstream_request_duration_seconds',
    help: 'Time for a call to an external service to return.',
    labels: ['host', 'operation', 'outcome'],
    buckets: Buckets.Upstream,
  }),

  // ── HTTP ────────────────────────────────────────────────────────────────
  /**
   * `route` is the Express route template, never the resolved path. The
   * difference between `/v1/runs/:id/events` and one series per run is the
   * difference between a metric and an outage.
   */
  HttpRequestDuration: defineHistogram({
    name: 'junction_http_request_duration_seconds',
    help: 'Time to serve an HTTP request, from the first middleware to the last byte.',
    labels: ['method', 'route', 'status', 'outcome'],
    buckets: Buckets.Request,
  }),
  HttpRequestsInFlight: defineGauge({
    name: 'junction_http_requests_in_flight',
    help: 'Requests currently being served.',
    labels: ['method'],
  }),

  // ── Persistence ─────────────────────────────────────────────────────────
  TransactionDuration: defineHistogram({
    name: 'junction_db_transaction_duration_seconds',
    help: 'Time a write transaction was open, from BEGIN to COMMIT or ROLLBACK.',
    labels: ['outcome'],
    buckets: Buckets.Internal,
  }),
  /**
   * `state` is `total`, `idle` or `waiting`. Waiting above zero for any length
   * of time means the pool is the bottleneck, and it is the cheapest early
   * warning a service has — it moves well before latency does.
   */
  DbPoolConnections: defineGauge({
    name: 'junction_db_pool_connections',
    help: 'Connections in the Postgres pool, by state.',
    labels: ['state'],
  }),
} as const;

/** The closed set `DbPoolConnections` is labelled with. */
export enum PoolState {
  Total = 'total',
  Idle = 'idle',
  Waiting = 'waiting',
}

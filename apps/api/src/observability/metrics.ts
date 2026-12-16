import { Buckets, CoreMetrics, defineCounter, defineGauge, defineHistogram } from '@junction/observability';

/** Millisecond steps at the bottom: a 2 ms query and a 7 ms one are different stories that `Internal` would bucket together. */
const FINE = [0.001, 0.002, 0.003, 0.005, 0.0075, 0.01, 0.025, 0.05, 0.1, 0.25, 1] as const;
/** A few facts to a whole schema: powers of four from a line to a quarter of a window. */
const CONTEXT_SIZE = [16, 64, 256, 1_024, 4_096, 16_384, 65_536] as const;

/**
 * What this service measures, spread over what the toolkit measures for it.
 *
 * The split is by ownership, not by subject. `CoreMetrics` is recorded by code
 * inside `@junction/observability` — the HTTP middleware, `observe()`, the
 * transaction wrapper — and would be identical in any service that imported
 * it. Everything below is recorded here.
 *
 * The rules, which `auditCatalogue` checks. No test runs it on this
 * catalogue yet, and the duration histograms without a trailing `outcome`
 * label would fail it:
 *
 * - Every name starts `junction_` and ends in its unit.
 * - Every metric has help text that reads as a sentence.
 * - **Labels are closed sets.** This is the one that takes discipline in this
 *   service, because the two most interesting dimensions — the tenant and the
 *   refusing resource key — are both unbounded. They go on the span, where
 *   they cost nothing, and never on a label, where each distinct value is a
 *   time series held for the whole retention window.
 *
 * Ad hoc measurement needs no entry: a block wrapped in `observe()` lands in
 * `CoreMetrics.Operation`.
 */
export const Metrics = {
  ...CoreMetrics,

  // ── steps ───────────────────────────────────────────────────────────────
  /**
   * A whole step, from the handler starting to a terminal state.
   *
   * `ModelCall` buckets rather than `Request` ones: a long generation
   * legitimately runs for minutes, and clipping at ten seconds would report
   * every one of them as `+Inf`.
   */
  StepDuration: defineHistogram({
    name: 'junction_step_duration_seconds',
    help: 'Time for one attempt of a step, by step kind and how the attempt ended.',
    labels: ['step', 'outcome'],
    buckets: Buckets.ModelCall,
  }),
  /**
   * How long a caller waited to see anything.
   *
   * The number that decides whether the product feels alive, and the one the
   * load generator's client-side `ttft` is compared against — when the two
   * disagree, the gap is the queue.
   */
  TimeToFirstToken: defineHistogram({
    name: 'junction_time_to_first_token_seconds',
    help: 'Time from a step starting to the first content part reaching the log.',
    labels: ['provider', 'outcome'],
    buckets: Buckets.Request,
  }),
  StepsInFlight: defineGauge({
    name: 'junction_steps_in_flight',
    help: 'Steps currently streaming on this pod.',
    labels: [],
  }),
  /**
   * `kind` is the classifier's own vocabulary, which is a closed set by
   * construction — see `classify-error.ts`. The provider's message is not.
   */
  StepFailures: defineCounter({
    name: 'junction_step_failures_total',
    help: 'Step attempts that failed, by step kind, classified error kind and whether it was final.',
    labels: ['step', 'kind', 'terminal'],
  }),
  StepRetries: defineCounter({
    name: 'junction_step_retries_total',
    help: 'Step attempts that will be retried, by step kind and classified error kind.',
    labels: ['step', 'kind'],
  }),
  /** The token ledger, in metric form, so spend is alertable without a query. */
  TokensUsed: defineCounter({
    name: 'junction_tokens_total',
    help: 'Tokens reported by a provider, by the part of the budget they came from.',
    labels: ['provider', 'kind', 'credential_source'],
  }),

  // ── the model call itself ───────────────────────────────────────────────
  ModelCallDuration: defineHistogram({
    name: 'junction_model_call_duration_seconds',
    help: 'Time a provider took to finish streaming one call.',
    labels: ['provider', 'outcome'],
    buckets: Buckets.ModelCall,
  }),

  // ── rate limits ─────────────────────────────────────────────────────────
  /**
   * Labelled with the verdict and nothing else, deliberately.
   *
   * The refusing key and the tenant are exactly the cardinality leak
   * `metric.ts` exists to prevent — a resource key is an open set the caller
   * shares in defining. Both go on the span, where a trace search can still
   * find them.
   */
  RateLimitDecisions: defineCounter({
    name: 'junction_rate_limit_decisions_total',
    help: 'Verdicts returned by the rate limiter, by surface and outcome.',
    labels: ['surface', 'verdict'],
  }),
  RateLimitTakeDuration: defineHistogram({
    name: 'junction_rate_limit_take_duration_seconds',
    help: 'Time for one all-or-nothing take across every key a call needs.',
    labels: ['surface', 'outcome'],
    buckets: Buckets.Internal,
  }),
  /** Where a drain's time and a park's time go, so the slow part is measured rather than guessed. */
  /**
   * A query from being sent on its connection to this pod handling the
   * answer: the round trip, the database's work, and however long the event
   * loop took to get to the reply. Waiting for the connection is `DbPoolWait`.
   */
  DbQuery: defineHistogram({
    name: 'junction_db_query_seconds',
    help: 'Time from sending a query to this pod handling its answer.',
    labels: [],
    buckets: FINE,
  }),
  // `kind` is the group commit's own: `resolve` or `release`.
  /** Taken as each write arrives: what decides whether it waits for company. */
  GroupCommitSlotsTaken: defineHistogram({
    name: 'junction_group_commit_slots_taken',
    help: 'Batches already out on this pod when a write arrived, of its group commit.',
    labels: ['kind'],
    buckets: [0, 1, 2, 4, 6, 8, 10, 12],
  }),
  /** A batch that fails and is split counts once, as it was first sent. */
  GroupCommitBatchSize: defineHistogram({
    name: 'junction_group_commit_batch_size',
    help: 'Writes sent in one statement by a group commit.',
    labels: ['kind'],
    buckets: [1, 2, 3, 5, 10, 20, 50],
  }),
  /** The wait for company, the cap, and holding back a write on rows a batch out has. */
  GroupCommitQueued: defineHistogram({
    name: 'junction_group_commit_queued_seconds',
    help: 'Time from a write arriving at its group commit to its batch being sent.',
    labels: ['kind'],
    buckets: [0, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.5],
  }),
  /** Every query, including those inside a transaction's first statement. */
  DbPoolWait: defineHistogram({
    name: 'junction_db_pool_wait_seconds',
    help: 'Time a query waited for a connection from the pool.',
    labels: [],
    buckets: Buckets.Request,
  }),
  /** A connection from checkout to release. Less the queries on it, what the process did while holding it. */
  DbConnectionHold: defineHistogram({
    name: 'junction_db_connection_hold_seconds',
    help: 'Time a connection was checked out of the pool.',
    labels: [],
    buckets: FINE,
  }),
  /** How late a timer fired: the event loop busy with something else. Bun reports its own lag as 0. */
  EventLoopDelay: defineHistogram({
    name: 'junction_event_loop_delay_seconds',
    help: 'How late a timer fired, sampled every 50 ms.',
    labels: [],
    buckets: FINE,
  }),
  /** From when a wake was due to when a worker started on it: the wake queue's backlog. */
  WakeLateness: defineHistogram({
    name: 'junction_wake_lateness_seconds',
    help: 'Time from when a wake was due to when a worker took it up.',
    labels: [],
    buckets: Buckets.Request,
  }),
  ResourcePhaseDuration: defineHistogram({
    name: 'junction_resource_phase_duration_seconds',
    help: 'Time in each part of draining a key or parking a step on one.',
    labels: ['phase'],
    buckets: Buckets.Internal,
  }),
  RateLimitTakeBatchDuration: defineHistogram({
    name: 'junction_rate_limit_take_batch_duration_seconds',
    help: "Time for one statement of the drain's takes, however many it held.",
    labels: ['outcome'],
    buckets: Buckets.Internal,
  }),
  RateLimitPaceDuration: defineHistogram({
    name: 'junction_rate_limit_pace_duration_seconds',
    help: "Time to place granted reservations on their keys' pace, as their work is about to go out.",
    labels: ['outcome'],
    buckets: Buckets.Internal,
  }),
  /** Reservations still open. A number that only grows means settle is broken. */
  RateLimitReservationsOpen: defineGauge({
    name: 'junction_rate_limit_reservations_open',
    help: 'Reservations taken and not yet settled.',
    labels: [],
  }),
  RateLimitReservationsLapsed: defineCounter({
    name: 'junction_rate_limit_reservations_lapsed_total',
    help: 'Reservations refunded by the sweeper because nothing settled them.',
    labels: [],
  }),

  // ── resource queues ─────────────────────────────────────────────────────
  // Labelled by the key's owner kind, `tenant` or `platform`, and nothing
  // finer. The key itself and the tenant are on the `resource.drain` span.
  /**
   * `refused`: the gate said wait. `queued`: someone was already waiting on
   * the key, so the step joined them without asking.
   */
  ResourceWaits: defineCounter({
    name: 'junction_resource_waits_total',
    help: 'Steps parked on a resource queue instead of running at once, by why.',
    labels: ['owner', 'reason'],
  }),
  /** The price of the policy, as the steps it held back felt it. */
  ResourceWaitDuration: defineHistogram({
    name: 'junction_resource_wait_duration_seconds',
    help: 'How long a parked step waited before a drain resolved it.',
    labels: ['owner', 'outcome'],
    buckets: [0.1, 1, 5, 15, 60, 300, 900, 3_600, 14_400],
  }),
  /** The queue depth per owner kind; the ATC's "orgs needing allocation", summed. */
  ResourceWaiters: defineGauge({
    name: 'junction_resource_waiters',
    help: 'Steps parked on resource queues, as of the last sweep.',
    labels: ['owner'],
  }),
  /** One drain of one key. It makes a gate call per grant, so it should stay a few of those long. */
  ResourceDrainDuration: defineHistogram({
    name: 'junction_resource_drain_duration_seconds',
    help: 'Time for one drain of one key, from taking its lease to letting go.',
    labels: ['owner', 'outcome'],
    buckets: Buckets.Request,
  }),

  // ── tools ───────────────────────────────────────────────────────────────
  ToolCallsRequested: defineCounter({
    name: 'junction_tool_calls_requested_total',
    help: 'Tool calls a model asked for, by whether they went to the caller or were resolved at once.',
    labels: ['outcome'],
  }),
  /**
   * How long a deferred call waited before it was cleared.
   *
   * The cost of the deferral policy, measured. Near zero means the buckets are
   * loose enough that gating tools is buying nothing; a long tail means a
   * tenant has outgrown a policy.
   */
  ToolDispatchDelay: defineHistogram({
    name: 'junction_tool_dispatch_delay_seconds',
    help: 'Time a tool call spent deferred before being dispatched.',
    labels: ['outcome'],
    buckets: Buckets.Lag,
  }),
  ToolResultsApplied: defineCounter({
    name: 'junction_tool_results_total',
    help: 'Tool results posted by callers, by what happened to each.',
    labels: ['disposition'],
  }),
  ToolCallsHandedOut: defineCounter({
    name: 'junction_tool_calls_handed_out_total',
    help: 'Queued tool calls handed to workers, by how: leased (pull) or sent by a push adapter.',
    labels: ['via'],
  }),
  ToolCallLeasesLapsed: defineCounter({
    name: 'junction_tool_call_leases_lapsed_total',
    help: 'Queued tool calls whose worker neither resolved nor renewed in time, handed out again.',
    labels: [],
  }),

  // ── streaming ───────────────────────────────────────────────────────────
  StreamPartsWritten: defineCounter({
    name: 'junction_stream_parts_total',
    help: 'Stream parts appended to the log.',
    labels: ['type'],
  }),
  StreamFlushDuration: defineHistogram({
    name: 'junction_stream_flush_duration_seconds',
    help: 'Time for one coalesced batch of stream parts to be written.',
    labels: ['outcome'],
    buckets: Buckets.Internal,
  }),
  StreamReaders: defineGauge({
    name: 'junction_stream_readers',
    help: 'SSE readers currently attached on this pod.',
    labels: [],
  }),
  StreamReconnects: defineCounter({
    name: 'junction_stream_reconnects_total',
    help: 'Readers that reattached with a Last-Event-ID and were served the tail.',
    labels: [],
  }),

  // ── credentials ─────────────────────────────────────────────────────────
  CredentialResolutions: defineCounter({
    name: 'junction_credential_resolutions_total',
    help: 'Provider credential lookups, by which key ended up being used.',
    labels: ['provider', 'source'],
  }),
  /** `lookup` is the deployment config's name for it, a closed set. `outcome`: ok, missing (404), failed. */
  CredentialCallback: defineHistogram({
    name: 'junction_credential_callback_seconds',
    help: 'Time a credential lookup endpoint took to answer, by lookup and outcome.',
    labels: ['lookup', 'outcome'],
    buckets: Buckets.Request,
  }),
  CredentialCallbackCache: defineCounter({
    name: 'junction_credential_callback_cache_total',
    help: 'Keys from a credential lookup found in memory (hit) or asked for (miss).',
    labels: ['lookup', 'result'],
  }),

  // ── context plugins ─────────────────────────────────────────────────────
  /** Plugin names are the deployment config's, a closed set like providers. */
  ContextCallbacks: defineHistogram({
    name: 'junction_context_callback_seconds',
    help: 'Time a context plugin endpoint took to answer a turn request, by plugin and outcome.',
    labels: ['plugin', 'outcome'],
    buckets: Buckets.Request,
  }),
  ContextTokens: defineHistogram({
    name: 'junction_context_tokens',
    help: 'Tokens a context plugin answer added to a prompt, by plugin.',
    labels: ['plugin'],
    buckets: CONTEXT_SIZE,
  }),
} as const;

/**
 * The phases a streaming API is actually judged on.
 *
 * A p99 of "request duration" is meaningless here — a step legitimately runs
 * for minutes — so the harness times the transitions that mean something to
 * whoever is waiting. Each of these has a server-side counterpart in
 * `junction_*`, and the interesting number is usually the *gap* between the
 * two: when client-observed `ttft` exceeds server-observed
 * `junction_time_to_first_token_seconds`, the difference is the queue.
 */
export enum Phase {
  /** Request sent → response headers. */
  Ttfb = 'ttfb',
  /** Request sent → first `text-delta`. What "feels alive" means. */
  Ttft = 'ttft',
  /** Between successive content parts — the jitter the 40 ms coalescing bounds. */
  InterToken = 'inter_token',
  /** Request sent → a tool call in `input-available`. */
  TimeToInterrupt = 'time_to_interrupt',
  /** Tool outputs posted → the continued stream's headers. */
  ToolTurnaround = 'tool_turnaround',
  /** Request sent → `[DONE]`. */
  RequestTotal = 'request_total',
  /** First request → the model's answer. */
  ConversationTotal = 'conversation_total',
  /** Stream dropped → first replayed part after `Last-Event-ID`. */
  ReconnectGap = 'reconnect_gap',
}

export interface Summary {
  count: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
  mean: number;
}

/**
 * Samples, kept in full rather than bucketed.
 *
 * A load run is thousands of samples, not millions, so exact percentiles cost
 * nothing and remove an entire category of argument about whether a regression
 * is real or a bucket boundary.
 */
export class Recorder {
  private readonly samples = new Map<string, number[]>();
  private readonly counters = new Map<string, number>();

  record(phase: Phase, tenantId: string, ms: number): void {
    // Keyed by tenant as well as phase, because the question a multi-tenant
    // load test exists to answer is whether one tenant's saturation is visible
    // to another — and an aggregate percentile cannot answer it.
    push(this.samples, `${phase}|${tenantId}`, ms);
    push(this.samples, `${phase}|*`, ms);
  }

  count(name: string, tenantId = '*', by = 1): void {
    this.counters.set(`${name}|${tenantId}`, (this.counters.get(`${name}|${tenantId}`) ?? 0) + by);
    if (tenantId !== '*') {
      this.counters.set(`${name}|*`, (this.counters.get(`${name}|*`) ?? 0) + by);
    }
  }

  counterValue(name: string, tenantId = '*'): number {
    return this.counters.get(`${name}|${tenantId}`) ?? 0;
  }

  summary(phase: Phase, tenantId = '*'): Summary | null {
    const values = this.samples.get(`${phase}|${tenantId}`);
    if (!values || values.length === 0) return null;

    const sorted = [...values].sort((a, b) => a - b);
    return {
      count: sorted.length,
      p50: quantile(sorted, 0.5),
      p95: quantile(sorted, 0.95),
      p99: quantile(sorted, 0.99),
      max: sorted[sorted.length - 1] as number,
      mean: sorted.reduce((total, value) => total + value, 0) / sorted.length,
    };
  }

  tenants(): string[] {
    const found = new Set<string>();
    for (const key of this.samples.keys()) {
      const tenant = key.split('|')[1];
      if (tenant && tenant !== '*') found.add(tenant);
    }
    return [...found].sort();
  }

  counters_(): Record<string, number> {
    return Object.fromEntries(this.counters);
  }
}

function push(into: Map<string, number[]>, key: string, value: number): void {
  const existing = into.get(key);
  if (existing) existing.push(value);
  else into.set(key, [value]);
}

/** Nearest-rank, which is the definition that does not interpolate a value that never happened. */
function quantile(sorted: readonly number[], q: number): number {
  const rank = Math.max(1, Math.ceil(q * sorted.length));
  return sorted[rank - 1] as number;
}

/**
 * Compares a run against a baseline and fails on a regression.
 *
 * The reason the harness writes JSON rather than only a table: a percentile
 * somebody eyeballs is a percentile nobody notices moving. This makes a run a
 * gate.
 */
export function regressions(
  current: Record<string, Summary | null>,
  baseline: Record<string, Summary | null>,
  tolerance: number,
): string[] {
  const failures: string[] = [];

  for (const [key, before] of Object.entries(baseline)) {
    const after = current[key];
    if (!before || !after) continue;

    const allowed = before.p99 * (1 + tolerance);
    if (after.p99 > allowed) {
      failures.push(
        `${key}: p99 ${after.p99.toFixed(0)}ms exceeds baseline ${before.p99.toFixed(0)}ms + ${Math.round(tolerance * 100)}%`,
      );
    }
  }

  return failures;
}

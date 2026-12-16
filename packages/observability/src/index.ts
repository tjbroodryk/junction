/**
 * Metrics to Prometheus, traces to OpenTelemetry, one name across both.
 *
 * The toolkit rather than the wiring: everything here is free functions and
 * plain classes, so domain and infrastructure code can measure itself without
 * acquiring a framework dependency to do it. `./nest` holds the one piece that
 * does need Nest — the request middleware — and an application owns its own
 * module, its own catalogue and its own collectors.
 *
 * ```ts
 * @Observed({ op: 'junction.build_prompt' })   // a whole method
 * await observe('limiter.take', work)          // a stretch inside one
 * await upstream('anthropic', 'stream', work)  // somebody else's service
 * Metrics.RunsInFlight.set({}, depth)          // a count or a level
 * ```
 *
 * The rule worth internalising: **a metric label is a closed set, a span
 * attribute is anything.** Prometheus keeps one series per label combination
 * for the whole retention window, so a label carrying a tenant, a conversation
 * or a resource key is a slow leak. Per-request detail goes on the span, where
 * it costs nothing — `observe(op, detail, work)` puts it there and never on a
 * label.
 */
export { Outcome } from './outcome.js';

export {
  type TelemetryConfig,
  type TelemetryIdentity,
  telemetryConfigFromEnv,
} from './config.js';
export { flushTelemetry, flushesPerRequest, startTelemetry, stopTelemetry } from './telemetry.js';
export { setTelemetryLogger, telemetryLogger, type TelemetryLogger } from './logger.js';

export {
  NOTHING_RECORDED,
  instrumentMethod,
  instrumented,
  observe,
  observeSync,
  operationRecorder,
  outcomeRecorder,
  timed,
  traced,
  upstream,
  type Detail,
  type Recorder,
  type Recording,
} from './observe.js';
export { Observed, Traced, Upstream, type ObservedOptions } from './observed.decorator.js';

export {
  currentTraceId,
  markFailed,
  recordingFor,
  setTracerName,
  tracer,
  tracerName,
} from './tracing/tracer.js';

export { Buckets } from './metrics/buckets.js';
export {
  CounterMetric,
  GaugeMetric,
  HistogramMetric,
  defineCounter,
  defineGauge,
  defineHistogram,
  type AnyMetric,
  type Declaration,
  type HistogramDeclaration,
  type LabelNames,
  type Labels,
} from './metrics/metric.js';
export { CoreMetrics, PoolState } from './metrics/core-catalogue.js';
export { auditCatalogue, metricNamingViolations } from './metrics/audit.js';
export {
  METRIC_PREFIX,
  collectRuntimeMetrics,
  registry,
  registryGeneration,
  resetMetrics,
  type MetricRegistry,
} from './metrics/registry.js';
export { MetricsServer } from './metrics/metrics-server.js';

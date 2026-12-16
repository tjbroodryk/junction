import type { MetricValueWithName } from 'prom-client';
import type { TelemetryConfig } from '../config.js';
import type { MetricRegistry } from './registry.js';

/**
 * A metric as `getMetricsAsJSON` returns it. prom-client's typings give
 * `type` as a numeric enum, but what it hands back is the string.
 */
export interface PromMetric {
  name: string;
  help: string;
  type: 'counter' | 'gauge' | 'histogram' | 'summary';
  values: MetricValueWithName<string>[];
}

/**
 * The registry as an OTLP/HTTP JSON `ExportMetricsServiceRequest`, for a
 * process nothing can scrape (a Lambda sandbox) that hands its metrics to a
 * collector instead.
 *
 * Cumulative, like a scrape: each process sends its running totals under its
 * own `service.instance.id`, and a sandbox that goes away leaves a series that
 * goes stale rather than one frozen in a Pushgateway for good. prom-client
 * stays the one place metrics are recorded; this is only another way out.
 */
export function otlpMetricsRequest(metrics: readonly PromMetric[], config: TelemetryConfig, now = Date.now()): unknown {
  const timeUnixNano = nanos(now);
  const startTimeUnixNano = nanos(PROCESS_START_MS);
  const converted = metrics.flatMap((metric): unknown[] => {
    switch (metric.type) {
      case 'counter':
        return [
          {
            name: metric.name,
            description: metric.help,
            sum: {
              aggregationTemporality: CUMULATIVE,
              isMonotonic: true,
              dataPoints: metric.values.map((value) => ({ attributes: attributes(value.labels), startTimeUnixNano, timeUnixNano, asDouble: value.value })),
            },
          },
        ];
      case 'gauge':
        return [
          {
            name: metric.name,
            description: metric.help,
            gauge: { dataPoints: metric.values.map((value) => ({ attributes: attributes(value.labels), timeUnixNano, asDouble: value.value })) },
          },
        ];
      case 'histogram':
        return [
          {
            name: metric.name,
            description: metric.help,
            histogram: {
              aggregationTemporality: CUMULATIVE,
              dataPoints: histogramPoints(metric.name, metric.values).map((point) => ({ ...point, startTimeUnixNano, timeUnixNano })),
            },
          },
        ];
      case 'summary':
        // Nothing declares one; a default runtime metric that became one is dropped here, not misread.
        return [];
    }
  });

  return {
    resourceMetrics: [
      {
        resource: {
          attributes: attributes({
            'service.name': config.serviceName,
            'service.version': config.version,
            'service.instance.id': config.instanceId,
            'deployment.environment.name': config.environment,
          }),
        },
        scopeMetrics: [{ scope: { name: config.serviceName }, metrics: converted }],
      },
    ],
  };
}

/** OTLP's `AGGREGATION_TEMPORALITY_CUMULATIVE`; enums are integers in OTLP JSON. */
const CUMULATIVE = 2;

const PROCESS_START_MS = Math.round(performance.timeOrigin);

/**
 * prom-client hands a histogram over the way the text format writes it: a
 * cumulative `_bucket` sample per `le`, then `_sum` and `_count`, for each
 * label set. OTLP wants one point per label set with per-bucket counts.
 */
function histogramPoints(name: string, values: readonly MetricValueWithName<string>[]) {
  const series = new Map<string, { labels: Record<string, string | number>; buckets: { le: number; count: number }[]; sum: number; count: number }>();
  for (const value of values) {
    const { le, ...labels } = value.labels as Record<string, string | number>;
    const key = JSON.stringify(Object.entries(labels).sort(([a], [b]) => a.localeCompare(b)));
    const entry = series.get(key) ?? { labels, buckets: [], sum: 0, count: 0 };
    series.set(key, entry);
    if (value.metricName === `${name}_bucket`) entry.buckets.push({ le: le === '+Inf' ? Number.POSITIVE_INFINITY : Number(le), count: value.value });
    else if (value.metricName === `${name}_sum`) entry.sum = value.value;
    else if (value.metricName === `${name}_count`) entry.count = value.value;
  }
  return [...series.values()].map((entry) => {
    const buckets = entry.buckets.sort((a, b) => a.le - b.le);
    return {
      attributes: attributes(entry.labels),
      count: String(entry.count),
      sum: entry.sum,
      bucketCounts: buckets.map((bucket, i) => String(bucket.count - (buckets[i - 1]?.count ?? 0))),
      explicitBounds: buckets.filter((bucket) => Number.isFinite(bucket.le)).map((bucket) => bucket.le),
    };
  });
}

/**
 * `instance` is left out: it is a default label for scraped processes, and
 * here `service.instance.id` already carries it, which a collector turns into
 * Prometheus's own `instance`.
 */
function attributes(labels: Partial<Record<string, string | number>>) {
  return Object.entries(labels)
    .filter(([key, value]) => key !== 'instance' && value !== undefined)
    .map(([key, value]) => ({ key, value: { stringValue: String(value) } }));
}

function nanos(ms: number): string {
  return (BigInt(Math.round(ms)) * 1_000_000n).toString();
}

/** Sends the registry to a collector's `/v1/metrics`. Throws on a failed send; the caller logs it. */
export async function exportOtlpMetrics(url: string, registry: MetricRegistry, config: TelemetryConfig): Promise<void> {
  const metrics = (await registry.getMetricsAsJSON()) as unknown as PromMetric[];
  const body = JSON.stringify(otlpMetricsRequest(metrics, config));
  const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body, signal: AbortSignal.timeout(1_000) });
  if (!response.ok) throw new Error(`${response.status} ${await response.text().catch(() => '')}`.trim());
}

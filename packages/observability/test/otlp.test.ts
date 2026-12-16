import { describe, expect, test } from 'bun:test';
import { Counter, Gauge, Histogram, type OpenMetricsContentType, Registry } from 'prom-client';
import { telemetryConfigFromEnv } from '../src/config.js';
import { otlpMetricsRequest, type PromMetric } from '../src/metrics/otlp.js';

const config = telemetryConfigFromEnv({ serviceName: 'otlp-test', metricsPort: 0 }, { OTEL_RESOURCE_ATTRIBUTES: 'service.instance.id=sandbox-1' });

interface Point {
  attributes: { key: string; value: { stringValue: string } }[];
  asDouble?: number;
  count?: string;
  sum?: number;
  bucketCounts?: string[];
  explicitBounds?: number[];
}
interface Converted {
  name: string;
  sum?: { aggregationTemporality: number; isMonotonic: boolean; dataPoints: Point[] };
  gauge?: { dataPoints: Point[] };
  histogram?: { aggregationTemporality: number; dataPoints: Point[] };
}

async function convert(record: (registry: Registry<OpenMetricsContentType>) => void): Promise<Converted[]> {
  const registry = new Registry<OpenMetricsContentType>();
  registry.setContentType(Registry.OPENMETRICS_CONTENT_TYPE);
  registry.setDefaultLabels({ service: 'otlp-test', instance: 'sandbox-1' });
  record(registry);
  const request = otlpMetricsRequest((await registry.getMetricsAsJSON()) as unknown as PromMetric[], config) as { resourceMetrics: { scopeMetrics: { metrics: Converted[] }[] }[] };
  return request.resourceMetrics[0]!.scopeMetrics[0]!.metrics;
}

const labels = (point: Point) => Object.fromEntries(point.attributes.map(({ key, value }) => [key, value.stringValue]));

describe('the registry as OTLP', () => {
  test('a counter is a cumulative monotonic sum, without the instance label the resource already carries', async () => {
    const [metric] = await convert((registry) => {
      new Counter({ name: 'junction_steps_total', help: 'h', labelNames: ['kind'], registers: [registry] }).inc({ kind: 'llm' }, 3);
    });
    expect(metric!.sum).toMatchObject({ aggregationTemporality: 2, isMonotonic: true });
    expect(metric!.sum!.dataPoints[0]!.asDouble).toBe(3);
    expect(labels(metric!.sum!.dataPoints[0]!)).toEqual({ kind: 'llm', service: 'otlp-test' });
  });

  test('a gauge is a gauge', async () => {
    const [metric] = await convert((registry) => {
      new Gauge({ name: 'junction_in_flight', help: 'h', registers: [registry] }).set(7);
    });
    expect(metric!.gauge!.dataPoints[0]!.asDouble).toBe(7);
  });

  test("a histogram's cumulative buckets become per-bucket counts, one point per label set", async () => {
    const [metric] = await convert((registry) => {
      const histogram = new Histogram({ name: 'junction_query_seconds', help: 'h', labelNames: ['op'], buckets: [0.1, 1], registers: [registry] });
      for (const value of [0.05, 0.5, 0.5, 5]) histogram.observe({ op: 'read' }, value);
      histogram.observe({ op: 'write' }, 0.05);
    });
    const points = metric!.histogram!.dataPoints;
    expect(points).toHaveLength(2);
    const read = points.find((point) => labels(point).op === 'read')!;
    expect(read).toMatchObject({ count: '4', sum: 6.05, explicitBounds: [0.1, 1], bucketCounts: ['1', '2', '1'] });
    expect(labels(read)).not.toHaveProperty('le');
  });
});

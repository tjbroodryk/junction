import { z } from 'zod';

/**
 * What this install exports, and to where.
 *
 * Parsed once from the environment and passed down, rather than read at the
 * point of use. Telemetry that reconfigures itself halfway through a process
 * is worse than telemetry that is off — a gap in a graph reads as an outage.
 *
 * Every variable is `OTEL_*`. The standard ones mean what the OpenTelemetry
 * specification says (`OTEL_SERVICE_NAME`, `OTEL_RESOURCE_ATTRIBUTES`,
 * `OTEL_TRACES_EXPORTER`, `OTEL_TRACES_SAMPLER_ARG`, `OTEL_METRICS_EXPORTER`,
 * `OTEL_METRIC_EXPORT_INTERVAL`, the `OTEL_EXPORTER_*` endpoints and ports).
 * Two are this package's own, named the same way because they configure the
 * same thing: `OTEL_EXPORTER_PUSHGATEWAY_ENDPOINT`, and
 * `OTEL_FLUSH_ON_RESPONSE`.
 */
export interface TelemetryConfig {
  /** The `service.name` on every span and the `service` label on every metric. */
  serviceName: string;
  /** `service.version`: the build, for telling one deploy's numbers from the last. */
  version: string;
  /** Deployment environment — `production`, `staging`, a developer's laptop. */
  environment: string;
  /**
   * This process, so one pod's numbers can be told from another's. Unique per
   * process, and with the Pushgateway it is also the group, so two processes
   * sharing one would overwrite each other's counters.
   */
  instanceId: string;

  tracing: {
    /** `OTEL_TRACES_EXPORTER`: `otlp`, or `none` for no spans at all. */
    enabled: boolean;
    /**
     * The OTLP/HTTP collector root — Jaeger's own, or a collector in front of
     * it. The signal path is appended (`/v1/traces`), which is the convention
     * every OTLP backend follows and what `OTEL_EXPORTER_OTLP_ENDPOINT` means
     * in the specification.
     */
    endpoint: string;
    /** `OTEL_TRACES_SAMPLER_ARG`: fraction of root traces kept, 0 to 1. */
    sampleRatio: number;
  };

  metrics: {
    /**
     * How metrics leave the process (`OTEL_METRICS_EXPORTER`). `prometheus`:
     * an endpoint on its own port, for a process that lives long enough to
     * be scraped. `pushgateway`: sent to a Prometheus Pushgateway, for one
     * that may not be there when the scraper comes (scale to zero, Lambda).
     * Each process pushes to its own group and deletes it on shutdown; see
     * `deleteMetricsGroup` for what that costs. `otlp`: sent to an
     * OpenTelemetry collector as OTLP, for a process with one beside it (the
     * Lambda image's collector extension, a sidecar). `none`: nothing is
     * collected or exported.
     */
    exporter: 'prometheus' | 'pushgateway' | 'otlp' | 'none';
    /** The scrape listener, off the product surface (`OTEL_EXPORTER_PROMETHEUS_PORT`, `_HOST`). See `metrics-server.ts`. */
    port: number;
    host: string;
    /** The Pushgateway, for `pushgateway` (`OTEL_EXPORTER_PUSHGATEWAY_ENDPOINT`). */
    pushgatewayUrl: string | null;
    /**
     * The collector's metrics URL, for `otlp`:
     * `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` as given, else `/v1/metrics` on
     * the tracing endpoint, as the specification has it.
     */
    otlpUrl: string;
    /** How often a long-lived process pushes, for `pushgateway` and `otlp` (`OTEL_METRIC_EXPORT_INTERVAL`, ms). */
    exportEveryMs: number;
  };

  /**
   * `OTEL_FLUSH_ON_RESPONSE`: whether buffered telemetry is also sent before
   * every HTTP response finishes, for a runtime that freezes or throttles a
   * process the moment it has answered, where anything still buffered is
   * lost. Off, it goes in the background as batches fill and timers fire.
   */
  flushOnResponse: boolean;
}

/**
 * What a process must say about itself before it can have telemetry.
 *
 * Required rather than defaulted, and that is the whole reason this argument
 * exists. Two processes sharing this package and an unset environment would
 * both default to the same service name and the same metrics port — so the
 * second one fails to bind, silently loses its metrics, and its spans merge
 * into the first one's service in Jaeger. Naming yourself is one line and it
 * cannot be got wrong by omission.
 */
export interface TelemetryIdentity {
  /** `@junction/api`. Ends up on every span and every series. */
  serviceName: string;
  /** The scrape port this process owns, when `OTEL_EXPORTER_PROMETHEUS_PORT` does not say. */
  metricsPort: number;
}

// The same field kinds as the service's `env.ts`: unset or blank is the
// default, anything else is checked and refused by name. Repeated here
// because this package stands on its own.

const given = z.preprocess((value) => (typeof value === 'string' ? value.trim() || undefined : undefined), z.string().optional());

const oneOf = <const T extends readonly [string, ...string[]]>(values: T, fallback: T[number]) =>
  given.transform((value, ctx): T[number] => {
    if (value === undefined) return fallback;
    if (values.includes(value)) return value;
    return refuse(ctx, `must be ${values.join(', ')}, not "${value}"`);
  });

const onOff = (fallback: boolean) =>
  given.transform((value, ctx) => {
    if (value === undefined) return fallback;
    if (value === 'on') return true;
    if (value === 'off') return false;
    return refuse(ctx, `is "${value}"; it is on or off`);
  });

const numeric = (ok: (n: number) => boolean, expected: string) =>
  given.transform((value, ctx) => {
    if (value === undefined) return undefined;
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || !ok(parsed)) return refuse(ctx, `is "${value}"; it is a number ${expected}`);
    return parsed;
  });

/**
 * `OTEL_RESOURCE_ATTRIBUTES`: `key=value,key=value`, as the specification
 * has it. Only the keys this package puts on its own resource are read.
 */
const resourceAttributes = given.transform((value) => {
  const attributes: Record<string, string> = {};
  for (const pair of (value ?? '').split(',')) {
    const at = pair.indexOf('=');
    if (at <= 0) continue;
    const key = pair.slice(0, at).trim();
    const attribute = pair.slice(at + 1).trim();
    if (key && attribute) attributes[key] = attribute;
  }
  return attributes;
});

function refuse(ctx: z.RefinementCtx, message: string): never {
  ctx.addIssue({ code: 'custom', message });
  return z.NEVER;
}

const shape = {
  OTEL_SERVICE_NAME: given,
  OTEL_RESOURCE_ATTRIBUTES: resourceAttributes,
  NODE_ENV: given,
  OTEL_TRACES_EXPORTER: oneOf(['otlp', 'none'], 'otlp'),
  OTEL_TRACES_SAMPLER_ARG: numeric((n) => n >= 0 && n <= 1, 'from 0 to 1'),
  OTEL_EXPORTER_OTLP_ENDPOINT: given,
  OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: given,
  OTEL_METRICS_EXPORTER: oneOf(['prometheus', 'pushgateway', 'otlp', 'none'], 'prometheus'),
  OTEL_EXPORTER_PROMETHEUS_PORT: numeric((n) => n > 0, 'greater than zero'),
  OTEL_EXPORTER_PROMETHEUS_HOST: given,
  OTEL_EXPORTER_PUSHGATEWAY_ENDPOINT: given,
  OTEL_METRIC_EXPORT_INTERVAL: numeric((n) => n > 0, 'greater than zero'),
  OTEL_FLUSH_ON_RESPONSE: onOff(false),
  AWS_LAMBDA_LOG_STREAM_NAME: given,
  AWS_LAMBDA_FUNCTION_NAME: given,
  HOSTNAME: given,
  POD_NAME: given,
};

/**
 * Reads the environment, defaulting to "on, pointed at localhost".
 *
 * On by default because the failure mode of the alternative is discovering
 * during an incident that the one service you needed to look at was the one
 * where nobody set the flag. A collector that is not there costs a warning
 * line per export attempt and nothing else — `startTelemetry` makes sure of
 * that — so the default is safe even on a laptop with no Jaeger running.
 *
 * A value that does not parse stops the boot naming the variable, as the
 * service's own settings do: a typo that quietly turned tracing off would
 * be found during the incident instead.
 */
export function telemetryConfigFromEnv(
  identity: TelemetryIdentity,
  env: NodeJS.ProcessEnv = process.env,
): TelemetryConfig {
  const result = z.object(shape).safeParse(env);
  if (!result.success) throw new Error(result.error.issues.map((issue) => `${issue.path.join('.')} ${issue.message}`).join('\n'));
  const read = result.data;
  const endpoint = read.OTEL_EXPORTER_OTLP_ENDPOINT ?? 'http://localhost:4318';
  const resource = read.OTEL_RESOURCE_ATTRIBUTES;
  return {
    serviceName: read.OTEL_SERVICE_NAME ?? identity.serviceName,
    version: resource['service.version'] ?? 'dev',
    environment: resource['deployment.environment.name'] ?? read.NODE_ENV ?? 'development',
    instanceId: resource['service.instance.id'] ?? instanceIdFrom(read),
    tracing: {
      enabled: read.OTEL_TRACES_EXPORTER === 'otlp',
      endpoint,
      sampleRatio: read.OTEL_TRACES_SAMPLER_ARG ?? 1,
    },
    metrics: {
      exporter: read.OTEL_METRICS_EXPORTER,
      port: read.OTEL_EXPORTER_PROMETHEUS_PORT ?? identity.metricsPort,
      host: read.OTEL_EXPORTER_PROMETHEUS_HOST ?? '0.0.0.0',
      pushgatewayUrl: read.OTEL_EXPORTER_PUSHGATEWAY_ENDPOINT ?? null,
      otlpUrl: read.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT ?? `${endpoint.replace(/\/$/, '')}/v1/metrics`,
      exportEveryMs: read.OTEL_METRIC_EXPORT_INTERVAL ?? 15_000,
    },
    flushOnResponse: read.OTEL_FLUSH_ON_RESPONSE,
  };
}

/**
 * The instance when `OTEL_RESOURCE_ATTRIBUTES` does not name it.
 *
 * Lambda before `HOSTNAME`, because a Lambda sandbox's hostname is not its
 * own and every sandbox's pid is about the same, so the old fallback gave
 * concurrent environments one Pushgateway group and they overwrote each
 * other's counters. The log stream is one per execution environment; its
 * name is `2026/10/12/[$LATEST]<32 hex>`, and only the hex is kept since a
 * `/` in a grouping value is not allowed in a Pushgateway path.
 */
function instanceIdFrom(read: z.output<z.ZodObject<typeof shape>>): string {
  const stream = read.AWS_LAMBDA_LOG_STREAM_NAME;
  if (stream) {
    const id = stream.slice(stream.lastIndexOf(']') + 1).replace(/[^A-Za-z0-9_-]/g, '');
    if (id) return `${read.AWS_LAMBDA_FUNCTION_NAME ?? 'lambda'}-${id}`;
  }
  return read.HOSTNAME ?? read.POD_NAME ?? `local-${process.pid}`;
}

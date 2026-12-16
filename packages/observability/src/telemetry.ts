import { Pushgateway } from 'prom-client';
import { type TelemetryConfig, type TelemetryIdentity, telemetryConfigFromEnv } from './config.js';
import { telemetryLogger } from './logger.js';
import { MetricsServer } from './metrics/metrics-server.js';
import { exportOtlpMetrics } from './metrics/otlp.js';
import { collectRuntimeMetrics, registry } from './metrics/registry.js';
import { setTracerName } from './tracing/tracer.js';
import { flushTracing, startTracing, stopTracing } from './tracing/provider.js';

const CONTEXT = 'Telemetry';
const server = new MetricsServer();
let started = false;
let active: TelemetryConfig | null = null;
let pushTimer: ReturnType<typeof setInterval> | null = null;

/**
 * Brings both signals up. Called from `main.ts` before Nest is created.
 *
 * Before, rather than from inside a module, for two reasons that pull the same
 * way: a tracer provider registered after the fact cannot retroactively record
 * the spans of the thing that started it, and a process that fails during
 * module initialisation is exactly the process whose telemetry you want. What
 * Nest owns is the other end — the app's `ObservabilityModule` shuts this down
 * through `enableShutdownHooks`, because Nest is what knows when the pod is
 * going away.
 *
 * Nothing here can stop the API starting. A collector that is not listening, a
 * metrics port already taken — both are logged and stepped over. The service's
 * job is to serve requests; the service's telemetry failing is a reason to page
 * somebody, not a reason to take the service down with it.
 */
export async function startTelemetry(
  identity: TelemetryIdentity,
  config: TelemetryConfig = telemetryConfigFromEnv(identity),
): Promise<void> {
  if (started) return;
  started = true;
  active = config;

  // The `service` label on every series and the instrumentation scope on every
  // span, so one Prometheus and one Jaeger can hold several processes of this
  // product without their numbers merging into each other.
  setTracerName(config.serviceName);
  registry().setDefaultLabels({
    service: config.serviceName,
    environment: config.environment,
    instance: config.instanceId,
  });

  startTracing(config);

  switch (config.metrics.exporter) {
    case 'none':
      return;
    case 'pushgateway':
      if (!config.metrics.pushgatewayUrl) {
        telemetryLogger().error('OTEL_METRICS_EXPORTER=pushgateway needs OTEL_EXPORTER_PUSHGATEWAY_ENDPOINT; metrics are not exported', CONTEXT);
        return;
      }
      collectRuntimeMetrics();
      startPushing(config);
      return;
    case 'otlp':
      collectRuntimeMetrics();
      telemetryLogger().log(`Metrics → ${config.metrics.otlpUrl} (OTLP)`, CONTEXT);
      startPushing(config);
      return;
    case 'prometheus':
      collectRuntimeMetrics();
      try {
        await server.start(config.metrics.host, config.metrics.port);
      } catch (error) {
        telemetryLogger().error(`Metrics endpoint could not start: ${String(error)}`, CONTEXT);
      }
  }
}

function startPushing(config: TelemetryConfig): void {
  pushTimer = setInterval(() => void pushMetrics(), config.metrics.exportEveryMs);
  pushTimer.unref?.();
}

/**
 * Sends everything buffered now: spans, and metrics when they are pushed.
 * For a process about to be frozen or stopped, which is the moment a batch
 * still in memory would be lost. Never throws.
 */
export async function flushTelemetry(): Promise<void> {
  await Promise.all([flushTracing(), pushMetrics()]);
}

/** Whether a response should wait for `flushTelemetry` before it finishes. See `TelemetryConfig.flushOnResponse`. */
export function flushesPerRequest(): boolean {
  return active?.flushOnResponse === true;
}

/**
 * Stops the scrape endpoint, flushes buffered spans and, with `pushgateway`,
 * deletes this process's Pushgateway group. Idempotent.
 */
export async function stopTelemetry(): Promise<void> {
  if (!started) return;
  started = false;
  if (pushTimer) clearInterval(pushTimer);
  pushTimer = null;
  const config = active;
  active = null;
  // A push still in flight would land after the delete and bring the group back.
  await Promise.all(pushesInFlight);
  await Promise.all([server.stop(), stopTracing(), config ? deleteMetricsGroup(config) : undefined]);
}

const pushesInFlight = new Set<Promise<void>>();

function pushMetrics(): Promise<void> {
  const config = active;
  if (!config) return Promise.resolve();
  const send = sendMetrics(config);
  if (!send) return Promise.resolve();
  const push = (async () => {
    try {
      await send();
    } catch (error) {
      telemetryLogger().warn(`Metrics push failed: ${String(error)}`, CONTEXT);
    }
  })();
  pushesInFlight.add(push);
  void push.finally(() => pushesInFlight.delete(push));
  return push;
}

/** How this process sends its metrics, or null when something scrapes them instead. */
function sendMetrics(config: TelemetryConfig): (() => Promise<void>) | null {
  switch (config.metrics.exporter) {
    case 'none':
    case 'prometheus':
      return null;
    case 'pushgateway': {
      const url = config.metrics.pushgatewayUrl;
      if (!url) return null;
      // Grouped by instance, so each process replaces its own series rather than another's.
      return () => new Pushgateway(url, {}, registry()).pushAdd({ jobName: config.serviceName, groupings: { instance: config.instanceId } }).then(() => undefined);
    }
    case 'otlp':
      return () => exportOtlpMetrics(config.metrics.otlpUrl, registry(), config);
  }
}

/**
 * The Pushgateway never forgets a group, and every process has its own, so
 * without this each pod or Lambda sandbox that ever ran leaves a frozen copy
 * of its series behind for good.
 *
 * Deleting instead of a last push, and the cost is real: whatever was counted
 * since Prometheus last scraped the gateway is never seen. A last push just
 * before the delete would not save it, since nothing scrapes in between. That
 * is at most one scrape interval per process lifetime, against series that
 * grow without bound. Lambda only signals shutdown when an extension is
 * registered (the Web Adapter is one) and allows a few hundred milliseconds,
 * hence the short timeout; a sandbox killed without the signal still leaks its
 * group. Exact counts on Lambda need delta-temporality OTLP metrics to a
 * collector, which this package does not export yet.
 */
async function deleteMetricsGroup(config: TelemetryConfig): Promise<void> {
  if (config.metrics.exporter !== 'pushgateway' || !config.metrics.pushgatewayUrl) return;
  try {
    await new Pushgateway(config.metrics.pushgatewayUrl, { timeout: 300 }, registry()).delete({
      jobName: config.serviceName,
      groupings: { instance: config.instanceId },
    });
  } catch (error) {
    telemetryLogger().warn(`Metrics group delete failed: ${String(error)}`, CONTEXT);
  }
}

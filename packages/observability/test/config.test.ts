import { describe, expect, test } from 'bun:test';
import { telemetryConfigFromEnv } from '../src/config.js';

const identity = { serviceName: 'config-test', metricsPort: 9464 };
const instanceOf = (env: NodeJS.ProcessEnv) => telemetryConfigFromEnv(identity, env).instanceId;

describe('instance id', () => {
  test('on Lambda, one per execution environment, from its log stream', () => {
    const lambda = { AWS_LAMBDA_FUNCTION_NAME: 'junction-api', HOSTNAME: '169.254.100.1' };
    const a = instanceOf({ ...lambda, AWS_LAMBDA_LOG_STREAM_NAME: '2026/10/12/[$LATEST]0123456789abcdef0123456789abcdef' });
    const b = instanceOf({ ...lambda, AWS_LAMBDA_LOG_STREAM_NAME: '2026/10/12/[$LATEST]fedcba9876543210fedcba9876543210' });
    expect(a).toBe('junction-api-0123456789abcdef0123456789abcdef');
    expect(b).not.toBe(a);
    // A `/` would need base64 in the Pushgateway path.
    expect(a).not.toContain('/');
  });

  test('an explicit one wins', () => {
    expect(instanceOf({ OTEL_RESOURCE_ATTRIBUTES: 'service.version=abc, service.instance.id=mine', AWS_LAMBDA_LOG_STREAM_NAME: '2026/10/12/[1]abc', HOSTNAME: 'h' })).toBe('mine');
  });

  test('elsewhere, the hostname, then the pod, then the pid', () => {
    expect(instanceOf({ HOSTNAME: 'api-7f9c', POD_NAME: 'pod' })).toBe('api-7f9c');
    expect(instanceOf({ POD_NAME: 'pod' })).toBe('pod');
    expect(instanceOf({})).toBe(`local-${process.pid}`);
  });
});

describe('the OTEL settings', () => {
  const read = (env: NodeJS.ProcessEnv) => telemetryConfigFromEnv(identity, env);

  test('default to on, scraped, pointed at localhost', () => {
    const config = read({});
    expect(config.tracing).toEqual({ enabled: true, endpoint: 'http://localhost:4318', sampleRatio: 1 });
    expect(config.metrics).toMatchObject({ exporter: 'prometheus', port: 9464, host: '0.0.0.0', pushgatewayUrl: null, otlpUrl: 'http://localhost:4318/v1/metrics', exportEveryMs: 15_000 });
    expect(config.flushOnResponse).toBe(false);
    expect(config.version).toBe('dev');
  });

  test('read the exporters, the sampler, the interval and the resource', () => {
    const config = read({
      OTEL_TRACES_EXPORTER: 'none',
      OTEL_TRACES_SAMPLER_ARG: '0.25',
      OTEL_METRICS_EXPORTER: 'pushgateway',
      OTEL_EXPORTER_PUSHGATEWAY_ENDPOINT: 'http://gw:9091',
      OTEL_EXPORTER_PROMETHEUS_PORT: '9999',
      OTEL_METRIC_EXPORT_INTERVAL: '5000',
      OTEL_FLUSH_ON_RESPONSE: 'on',
      OTEL_RESOURCE_ATTRIBUTES: 'service.version=1a2b,deployment.environment.name=staging',
      NODE_ENV: 'production',
    });
    expect(config.tracing).toMatchObject({ enabled: false, sampleRatio: 0.25 });
    expect(config.metrics).toMatchObject({ exporter: 'pushgateway', pushgatewayUrl: 'http://gw:9091', port: 9999, exportEveryMs: 5000 });
    expect(config.flushOnResponse).toBe(true);
    expect(config.version).toBe('1a2b');
    expect(config.environment).toBe('staging');
  });

  test('refuse a value that does not parse rather than run as the default', () => {
    expect(() => read({ OTEL_TRACES_EXPORTER: 'off' })).toThrow('OTEL_TRACES_EXPORTER must be otlp, none');
    expect(() => read({ OTEL_METRICS_EXPORTER: 'scrape' })).toThrow('OTEL_METRICS_EXPORTER');
    expect(() => read({ OTEL_TRACES_SAMPLER_ARG: '2' })).toThrow('from 0 to 1');
    expect(() => read({ OTEL_EXPORTER_PROMETHEUS_PORT: 'abc' })).toThrow('OTEL_EXPORTER_PROMETHEUS_PORT');
    expect(() => read({ OTEL_FLUSH_ON_RESPONSE: 'true' })).toThrow('on or off');
  });
});

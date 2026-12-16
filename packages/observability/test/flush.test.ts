import { afterAll, describe, expect, test } from 'bun:test';
import { createServer, type Server } from 'node:http';
import type { Response } from 'express';
import { beforeResponseEnd } from '../src/http/before-response-end.js';
import { flushTelemetry, flushesPerRequest, startTelemetry, stopTelemetry } from '../src/telemetry.js';
import { telemetryConfigFromEnv } from '../src/config.js';
import { resetMetrics } from '../src/metrics/registry.js';

const listen = (server: Server) =>
  new Promise<string>((resolve) => server.listen(0, () => resolve(`http://localhost:${(server.address() as { port: number }).port}`)));

describe('telemetry for a process that is frozen once it answers', () => {
  const servers: Server[] = [];
  afterAll(() => {
    for (const server of servers) server.close();
  });

  test('the response ends only once the work is done', async () => {
    const order: string[] = [];
    const server = createServer((_request, response) => {
      beforeResponseEnd(response as unknown as Response, async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        order.push('flushed');
      }, 2_000);
      response.end('ok');
    });
    servers.push(server);
    const started = Date.now();
    expect(await (await fetch(await listen(server))).text()).toBe('ok');
    order.push('answered');
    expect(order).toEqual(['flushed', 'answered']);
    expect(Date.now() - started).toBeGreaterThanOrEqual(90);
  });

  test('work that hangs holds the response no longer than the cap', async () => {
    const server = createServer((_request, response) => {
      beforeResponseEnd(response as unknown as Response, () => new Promise(() => undefined), 100);
      response.end('ok');
    });
    servers.push(server);
    const started = Date.now();
    expect(await (await fetch(await listen(server))).text()).toBe('ok');
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  test('pushed metrics go to the Pushgateway, grouped by instance, on a flush', async () => {
    const pushes: string[] = [];
    const gateway = createServer((request, response) => {
      pushes.push(`${request.method} ${request.url}`);
      request.resume();
      request.on('end', () => response.writeHead(200).end());
    });
    servers.push(gateway);
    const url = await listen(gateway);
    const config = telemetryConfigFromEnv(
      { serviceName: 'flush-test' },
      { OTEL_METRICS_EXPORTER: 'pushgateway', OTEL_EXPORTER_PUSHGATEWAY_ENDPOINT: url, OTEL_FLUSH_ON_RESPONSE: 'on', OTEL_TRACES_EXPORTER: 'none' },
    );
    await startTelemetry({ serviceName: 'flush-test' }, config);
    try {
      expect(flushesPerRequest()).toBe(true);
      await flushTelemetry();
      expect(pushes).toHaveLength(1);
      expect(pushes[0]).toStartWith('POST /metrics/job/flush-test/instance/');
    } finally {
      await stopTelemetry();
    }
    expect(flushesPerRequest()).toBe(false);
    // Shutdown removes the group instead of pushing again, so it does not linger on the gateway.
    expect(pushes).toEqual([pushes[0], `DELETE ${pushes[0].slice('POST '.length)}`]);
  });

  test('a push still in flight at shutdown lands before the group is deleted', async () => {
    const pushes: string[] = [];
    const gateway = createServer((request, response) => {
      request.resume();
      request.on('end', () =>
        setTimeout(() => {
          pushes.push(request.method ?? '');
          response.writeHead(200).end();
        }, request.method === 'POST' ? 100 : 0),
      );
    });
    servers.push(gateway);
    const config = telemetryConfigFromEnv(
      { serviceName: 'flush-test' },
      { OTEL_METRICS_EXPORTER: 'pushgateway', OTEL_EXPORTER_PUSHGATEWAY_ENDPOINT: await listen(gateway), OTEL_TRACES_EXPORTER: 'none' },
    );
    // The previous test registered the runtime collectors on this registry.
    resetMetrics();
    await startTelemetry({ serviceName: 'flush-test' }, config);
    void flushTelemetry();
    await stopTelemetry();
    expect(pushes).toEqual(['POST', 'DELETE']);
  });

  test('with otlp, a flush sends the registry to the collector, and shutdown deletes nothing', async () => {
    const requests: { line: string; body: { resourceMetrics: { resource: { attributes: { key: string }[] } }[] } }[] = [];
    const collector = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk) => (body += chunk));
      request.on('end', () => {
        requests.push({ line: `${request.method} ${request.url}`, body: JSON.parse(body) });
        response.writeHead(200).end('{}');
      });
    });
    servers.push(collector);
    const config = telemetryConfigFromEnv(
      { serviceName: 'flush-test' },
      { OTEL_METRICS_EXPORTER: 'otlp', OTEL_EXPORTER_OTLP_ENDPOINT: await listen(collector), OTEL_FLUSH_ON_RESPONSE: 'on', OTEL_TRACES_EXPORTER: 'none' },
    );
    resetMetrics();
    await startTelemetry({ serviceName: 'flush-test' }, config);
    try {
      await flushTelemetry();
    } finally {
      await stopTelemetry();
    }
    expect(requests.map((request) => request.line)).toEqual(['POST /v1/metrics']);
    expect(requests[0]!.body.resourceMetrics[0]!.resource.attributes.map((attribute) => attribute.key)).toContain('service.instance.id');
  });
});

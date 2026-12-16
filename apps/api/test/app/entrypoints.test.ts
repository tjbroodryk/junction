import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import 'reflect-metadata';
import { createServer } from 'node:net';
import type { INestApplication } from '@nestjs/common';
import { bootEntrypoints, selectEntrypoints } from '../../src/boot/boot.js';
import { getEntrypoint, listEntrypoints, resolveEntrypoints } from '../../src/boot/entrypoint.js';
import '../../src/boot/entrypoints.js';
import { TEST_URL, closeTestPool } from '../support/database.js';
import { SERVICE_KEY } from '../support/service.js';

const freePort = () =>
  new Promise<number>((resolve) => {
    const server = createServer().listen(0, () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });

describe('entrypoints', () => {
  // The names are a contract: Dockerfiles, Kubernetes args and Lambda env select by them.
  test('are exactly these, with migrate the first job', () => {
    expect(listEntrypoints().map((entry) => entry.options.name).sort()).toEqual(['dispatcher', 'http', 'internal', 'migrate', 'sweep']);
    expect(getEntrypoint('migrate')!.options).toMatchObject({ mode: 'job', priority: 0 });
    expect(getEntrypoint('sweep')!.options.mode).toBe('job');
    expect(getEntrypoint('migrate')!.options.priority).toBeLessThan(getEntrypoint('sweep')!.options.priority);
    for (const name of ['http', 'internal', 'dispatcher']) expect(getEntrypoint(name)!.options.mode).toBe('service');
    expect(getEntrypoint('http')!.options.roles).toEqual({ http: true });
    expect(getEntrypoint('dispatcher')!.options.roles).toEqual({ dispatcher: true });
  });

  test('are chosen by flags, then JUNCTION_ENTRYPOINTS, then migrate and http', () => {
    expect(selectEntrypoints([], {})).toEqual(['migrate', 'http']);
    expect(selectEntrypoints(['--migrate'], { JUNCTION_ENTRYPOINTS: 'internal' })).toEqual(['migrate']);
    expect(selectEntrypoints(['--http', '-e', 'dispatcher', '--entrypoint=internal,sweep'], {})).toEqual(['http', 'dispatcher', 'internal', 'sweep']);
    expect(selectEntrypoints([], { JUNCTION_ENTRYPOINTS: ' internal , dispatcher ' })).toEqual(['internal', 'dispatcher']);
    expect(selectEntrypoints(['--http', '--http'], {})).toEqual(['http']);
    expect(() => selectEntrypoints(['serve'], {})).toThrow('Unexpected argument');
    expect(() => selectEntrypoints(['-e'], {})).toThrow('needs an entrypoint name');
    expect(() => resolveEntrypoints(['serve'])).toThrow('There are: dispatcher, http, internal, migrate, sweep');
  });

  describe('booted', () => {
    const apps: INestApplication[] = [];
    const boot = async (names: string[]) => {
      process.env.PORT = String(await freePort());
      const app = await bootEntrypoints(names, process.env);
      if (app) apps.push(app);
      return { app, base: `http://localhost:${process.env.PORT}` };
    };

    beforeAll(() => {
      Object.assign(process.env, {
        DATABASE_URL: TEST_URL,
        JUNCTION_SCHEDULER: 'local',
        JUNCTION_EVENT_BUS: 'memory',
        JUNCTION_API_KEY: SERVICE_KEY,
        OTEL_TRACES_EXPORTER: 'none',
        OTEL_METRICS_EXPORTER: 'none',
      });
    });

    afterAll(async () => {
      for (const app of apps) await app.close();
      delete process.env.PORT;
      await closeTestPool();
    });

    test('jobs alone run and leave nothing to serve', async () => {
      expect((await boot(['migrate'])).app).toBeNull();
    }, 60_000);

    test('internal answers health and internal routes, and 404s the API', async () => {
      const { base } = await boot(['internal']);
      expect((await fetch(`${base}/v1/health`)).status).toBe(200);
      expect((await fetch(`${base}/v1/runs`)).status).toBe(404);
      expect((await fetch(`${base}/v1/internalish`)).status).toBe(404);
      // No token configured: the internal routes are not there either, but past the gate.
      expect((await fetch(`${base}/v1/internal/sweep`, { method: 'POST' })).status).toBe(404);
    }, 30_000);

    test('http with internal is the whole API', async () => {
      const { base } = await boot(['http', 'internal']);
      expect((await fetch(`${base}/v1/runs`)).status).toBe(401);
    }, 30_000);
  });
});

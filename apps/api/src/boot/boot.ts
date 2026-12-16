import type { INestApplication } from '@nestjs/common';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { startTelemetry } from '@junction/observability';
import { AppModule } from '../app.module.js';
import { backendWarnings, resolvedBackend } from '../backend.js';
import { JUNCTION_CONFIG, DEFAULT_METRICS_PORT, SERVICE_NAME, type JunctionConfig } from '../config.js';
import { type Env, commaList, readEnv, text } from '../env.js';
import { type EntrypointContext, resolveEntrypoints } from './entrypoint.js';
import { DEFAULT_ENTRYPOINTS } from './entrypoints.js';
import type { AppRoles } from './roles.js';

/**
 * Which entrypoints to run: `--<name>` flags and `-e <name>` /
 * `--entrypoint <name>` (comma lists too) from the command line, else
 * `JUNCTION_ENTRYPOINTS` (a comma list, for a platform where setting the
 * environment is easier than the command), else `migrate` and `http`.
 *
 * In an image whose ENTRYPOINT is the server, a Kubernetes container's
 * `args: ["--migrate"]` is the whole selection.
 */
export function selectEntrypoints(argv: readonly string[], env: Env = process.env): string[] {
  const split = (value: string) => value.split(',').map((name) => name.trim()).filter(Boolean);
  const names: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '-e' || arg === '--entrypoint') {
      i += 1;
      const value = argv[i];
      if (!value) throw new Error(`${arg} needs an entrypoint name`);
      names.push(...split(value));
    } else if (arg.startsWith('--entrypoint=')) {
      names.push(...split(arg.slice('--entrypoint='.length)));
    } else if (arg.startsWith('--') && arg.length > 2) {
      names.push(arg.slice(2));
    } else {
      throw new Error(`Unexpected argument "${arg}": entrypoints are --<name> or -e <name>`);
    }
  }
  if (names.length === 0) names.push(...readEnv({ JUNCTION_ENTRYPOINTS: commaList() }, env).JUNCTION_ENTRYPOINTS);
  if (names.length === 0) names.push(...DEFAULT_ENTRYPOINTS);
  return [...new Set(names)];
}

/**
 * Runs the named entrypoints in this pod: the jobs first, in priority
 * order, then one app for every service entrypoint together, with the
 * union of their roles. Resolves to the app, or to null when there were
 * only jobs and the process has nothing left to do. A job that throws stops
 * the boot.
 */
export async function bootEntrypoints(names: readonly string[], env: Env = process.env): Promise<INestApplication | null> {
  const entries = resolveEntrypoints(names);
  const ctx: EntrypointContext = { names: new Set(names), env };
  const jobs = entries.filter((entry) => entry.options.mode === 'job').sort((a, b) => a.options.priority - b.options.priority);
  const services = entries.filter((entry) => entry.options.mode === 'service');

  for (const job of jobs) {
    const handler = new job.handler();
    if (!handler.run) throw new Error(`Job entrypoint "${job.options.name}" has no run()`);
    await handler.run(ctx);
  }
  if (services.length === 0) return null;

  // Telemetry before the app, so the tracer exists before anything it should
  // trace, and a boot that fails is one whose metrics you can read.
  await startTelemetry({ serviceName: SERVICE_NAME, metricsPort: DEFAULT_METRICS_PORT });
  const roles: AppRoles = {
    http: services.some((service) => service.options.roles.http === true),
    dispatcher: services.some((service) => service.options.roles.dispatcher === true),
  };
  const handlers = services.map((service) => new service.handler());
  const app = await NestFactory.create<NestExpressApplication>(AppModule.forRoot({ env, roles }), { bufferLogs: false, bodyParser: false });
  // Express's default is 100kb, and a run brings its definition: a workflow
  // of a dozen agents with real system prompts is past that before its input.
  const bodyLimit = readEnv({ JUNCTION_BODY_LIMIT: text() }, env).JUNCTION_BODY_LIMIT ?? '10mb';
  app.useBodyParser('json', { limit: bodyLimit });
  app.useBodyParser('urlencoded', { limit: bodyLimit, extended: true });
  app.setGlobalPrefix('v1');
  app.enableShutdownHooks();
  for (const handler of handlers) await handler.configure?.(app, ctx);

  // Listening before the boot hooks, so health checks answer while the slower things start.
  const config = app.get<JunctionConfig>(JUNCTION_CONFIG);
  await app.listen(config.port);
  Logger.log(`Listening on http://localhost:${config.port}/v1 as ${services.map((service) => service.options.name).join(' + ')}`, 'junction');
  // What each adapter resolved to, whether set on its own or by JUNCTION_BACKEND.
  const backend = Object.entries(resolvedBackend(env)).map(([name, value]) => `${name.replace('JUNCTION_', '').toLowerCase()}=${value}`);
  Logger.log(`Backend: ${backend.join(' ')}`, 'junction');
  for (const warning of backendWarnings(env)) Logger.warn(warning, 'junction');

  for (const handler of handlers) await handler.boot?.(app, ctx);
  return app;
}

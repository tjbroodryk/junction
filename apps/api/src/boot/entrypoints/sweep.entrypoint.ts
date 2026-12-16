import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { flushTelemetry } from '@junction/observability';
import { AppModule } from '../../app.module.js';
import { Sweeper } from '../../harness/application/sweeper.js';
import { WakeDispatcher } from '../../harness/application/wake-dispatcher.js';
import { Entrypoint, type EntrypointContext, type EntrypointHandler } from '../entrypoint.js';

/**
 * One sweep and one pass over the wakes that have come due. For a deployment
 * with nothing running between requests to do it: a Kubernetes CronJob, or
 * anything that runs the image on a schedule. The HTTP form is
 * `POST /v1/internal/sweep`.
 */
export async function sweepOnce(env: NodeJS.ProcessEnv = process.env): Promise<{ swept: unknown; delivered: number }> {
  const app = await NestFactory.createApplicationContext(AppModule.forRoot({ env, roles: { http: false } }), { logger: ['error', 'warn'] });
  try {
    const swept = await app.get(Sweeper).sweepIfMine();
    const dispatcher = app.get(WakeDispatcher, { strict: false });
    const delivered = await dispatcher.dispatchDue();
    // A direct sender's sends are the work itself, which `dispatchDue` does not wait for.
    await dispatcher.stop();
    return { swept, delivered };
  } finally {
    await app.close();
    await flushTelemetry();
  }
}

@Entrypoint({ name: 'sweep', mode: 'job', priority: 10 })
export class SweepEntrypoint implements EntrypointHandler {
  async run(ctx: EntrypointContext): Promise<void> {
    Logger.log(JSON.stringify(await sweepOnce(ctx.env)), 'sweep');
  }
}

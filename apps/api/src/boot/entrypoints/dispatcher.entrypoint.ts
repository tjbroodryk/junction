import { Logger } from '@nestjs/common';
import { harnessRuntimeFromEnv } from '../../harness/harness.module.js';
import { Entrypoint, type EntrypointContext, type EntrypointHandler } from '../entrypoint.js';

/**
 * The always-on wake dispatcher: sends each wake in the push scheduler's
 * outbox as it comes due. One or two per deployment, on a pod that keeps
 * running. Without `http` it serves only health checks and internal routes.
 */
@Entrypoint({ name: 'dispatcher', roles: { dispatcher: true } })
export class DispatcherEntrypoint implements EntrypointHandler {
  boot(_app: unknown, ctx: EntrypointContext): void {
    const kind = harnessRuntimeFromEnv(ctx.env).scheduler.kind;
    if (kind !== 'push') Logger.warn(`the dispatcher sends the push scheduler's wakes, and JUNCTION_SCHEDULER is ${kind}: it has nothing to do`, 'dispatcher');
  }
}

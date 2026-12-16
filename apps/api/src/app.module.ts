import { type DynamicModule, Inject, type MiddlewareConsumer, Module, type NestModule } from '@nestjs/common';
import { FlushTelemetryMiddleware } from '@junction/observability/nest';
import { APP_ROLES, type AppRoles, DEFAULT_ROLES } from './boot/roles.js';
import { InternalRoutesOnlyMiddleware } from './http/internal-routes-only.middleware.js';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { redisConnectionFromEnv } from './backend.js';
import { junctionConfigFromEnv } from './config.js';
import { RedisModule } from './redis.module.js';
import { CoreModule } from './core.module.js';
import { DatabaseModule } from './database/database.module.js';
import { EventBusModule, eventBusTransportConfigFromEnv } from './event-bus/event-bus.module.js';
import { HarnessModule, harnessRuntimeFromEnv } from './harness/harness.module.js';
import { HealthController } from './health/health.controller.js';
import { DomainExceptionFilter } from './http/domain-exception.filter.js';
import { LimitsModule, limitsStoreConfigFromEnv } from './limits/limits.module.js';
import { TenancyModule } from './tenancy/tenancy.module.js';
import { AccessGuard } from './tenancy/interface/access.guard.js';
import { TenantsController } from './tenancy/interface/tenants.controller.js';
import { PoliciesController } from './limits/interface/policies.controller.js';
import { CredentialsModule } from './credentials/credentials.module.js';
import { CredentialsController } from './credentials/interface/credentials.controller.js';
import { DeploymentBootstrap } from './deployment/application/deployment-bootstrap.js';
import { DEPLOYMENT_STORE } from './deployment/application/deployment-store.js';
import { DeploymentReconciler } from './deployment/application/reconciler.js';
import { PostgresDeploymentStore } from './deployment/infrastructure/postgres/postgres-deployment-store.js';
import { EventLoopDelay } from './observability/event-loop-delay.js';
import { TelemetryShutdown } from './observability/telemetry-shutdown.js';
import { PluginsController } from './plugins/interface/plugins.controller.js';
import { TenantRunsController } from './harness/interface/tenant-runs.controller.js';

/**
 * The composition root.
 *
 * One guard, for the service key and the tenant a request names, and the
 * domain error filter on every route. The harness decides its own wiring from
 * `JUNCTION_SCHEDULER`.
 *
 * `forRoot` reads the environment it is given when called, not the
 * process's when this file is imported, so a process (a test run) can build
 * it more than once. The `.env` beside the server is bun's to load, not
 * ours. `roles` are what the process's entrypoints asked for (`src/boot`).
 */
@Module({
  imports: [DatabaseModule, TenancyModule, CredentialsModule],
  controllers: [HealthController, TenantsController, TenantRunsController, PoliciesController, CredentialsController, PluginsController],
  providers: [
    { provide: DEPLOYMENT_STORE, useClass: PostgresDeploymentStore },
    DeploymentReconciler,
    DeploymentBootstrap,
    TelemetryShutdown,
    EventLoopDelay,
    { provide: APP_GUARD, useClass: AccessGuard },
    { provide: APP_FILTER, useClass: DomainExceptionFilter },
  ],
})
export class AppModule implements NestModule {
  constructor(@Inject(APP_ROLES) private readonly roles: AppRoles) {}

  static forRoot(options: { env?: NodeJS.ProcessEnv; roles?: Partial<AppRoles> } = {}): DynamicModule {
    const env = options.env ?? process.env;
    const roles = { ...DEFAULT_ROLES, ...options.roles };
    const runtime = harnessRuntimeFromEnv(env);
    const scheduler = runtime.scheduler.kind === 'push' ? { ...runtime.scheduler, runWakeDispatcher: roles.dispatcher } : runtime.scheduler;
    const redis = redisConnectionFromEnv(env);
    return {
      module: AppModule,
      imports: [
        ...(redis ? [RedisModule.forRoot(redis)] : []),
        CoreModule.forRoot(junctionConfigFromEnv(env)),
        EventBusModule.forRoot(eventBusTransportConfigFromEnv(env)),
        LimitsModule.forRoot(limitsStoreConfigFromEnv(env)),
        HarnessModule.forRoot({ ...runtime, scheduler }),
      ],
      providers: [{ provide: APP_ROLES, useValue: roles }],
    };
  }

  configure(consumer: MiddlewareConsumer): void {
    if (!this.roles.http) consumer.apply(InternalRoutesOnlyMiddleware).forRoutes('{*path}');
    // Not on health: it records nothing worth sending, and a readiness probe (the Lambda Web
    // Adapter's) would wait on the collector before the sandbox takes any traffic.
    consumer.apply(FlushTelemetryMiddleware).exclude('health').forRoutes('{*path}');
  }
}

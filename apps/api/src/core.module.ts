import { type DynamicModule, Global, Module } from '@nestjs/common';
import { JUNCTION_CONFIG, type JunctionConfig } from './config.js';
import { SECRET_VAULT } from './credentials/application/secret-vault.js';
import { CALLBACK_CREDENTIALS } from './credentials/application/credential-callbacks.js';
import { CallbackCredentials } from './credentials/infrastructure/callback-credentials.js';
import { vaultFor } from './credentials/infrastructure/vault-factory.js';
import { PgUnitOfWork, UNIT_OF_WORK, type UnitOfWork } from './database/unit-of-work.js';
import { CLOCK, newPodId, POD_ID, SystemClock } from './kernel/index.js';
import { DEPLOYMENT_CONFIG, loadDeploymentConfig } from './deployment/application/load.js';
import { CATALOG_CONFIG, type CatalogConfig } from './models/application/model-deployments.js';
import type { DeploymentConfig } from './deployment/domain/config.js';
import { PLUGIN_REGISTRY, PluginRegistry } from './plugins/application/plugin-registry.js';
import { TURN_CONTEXT_FETCHER } from './plugins/application/turn-context-fetcher.js';
import { ContextCallbackClient } from './plugins/infrastructure/context-callback.js';

/**
 * What every context needs and none should import plumbing for: the parsed
 * configuration, the clock, this pod's id, the vault.
 *
 * The vault is chosen at deploy time by `JUNCTION_VAULT`. The in-memory one
 * is right for a laptop and wrong for an install, so a production boot
 * with it refuses in `junctionConfigFromEnv` rather than quietly forgetting
 * every tenant key on restart.
 *
 * The configuration is handed in, parsed by `AppModule.forRoot` from the
 * environment it was given, so a test that builds the application with an
 * environment of its own is not quietly reading the process's.
 */
@Global()
@Module({
  providers: [
    { provide: CLOCK, useClass: SystemClock },
    { provide: POD_ID, useFactory: newPodId },
    {
      provide: SECRET_VAULT,
      inject: [JUNCTION_CONFIG, UNIT_OF_WORK],
      useFactory: (config: JunctionConfig, uow: UnitOfWork) => vaultFor(config.vault, uow),
    },
    // Bound here rather than in `DatabaseModule`: the unit of work imports the
    // database token, and a module that imported the unit of work back would
    // evaluate that token before it exists.
    { provide: UNIT_OF_WORK, useClass: PgUnitOfWork },
    // Read once at boot: the reconciler applies it and the plugin registry reads its plugins.
    {
      provide: DEPLOYMENT_CONFIG,
      inject: [JUNCTION_CONFIG],
      useFactory: (config: JunctionConfig) => (config.deploymentConfig ? loadDeploymentConfig(config.deploymentConfig) : null),
    },
    {
      provide: PLUGIN_REGISTRY,
      inject: [DEPLOYMENT_CONFIG],
      useFactory: (config: DeploymentConfig | null) => new PluginRegistry(config?.plugins ?? {}),
    },
    // The context plugins' secrets live here and nowhere else: a run carries the spec without them.
    {
      provide: TURN_CONTEXT_FETCHER,
      inject: [DEPLOYMENT_CONFIG],
      useFactory: (config: DeploymentConfig | null) => new ContextCallbackClient(config?.pluginSecrets ?? {}),
    },
    // Credential lookups' secrets too: a key is asked of them per call and kept in this pod's memory only.
    {
      provide: CALLBACK_CREDENTIALS,
      inject: [DEPLOYMENT_CONFIG],
      useFactory: (config: DeploymentConfig | null) => new CallbackCredentials(config?.platform.credentialLookups ?? {}),
    },
    {
      provide: CATALOG_CONFIG,
      inject: [DEPLOYMENT_CONFIG],
      useFactory: (config: DeploymentConfig | null): CatalogConfig => ({
        offered: config?.platform.offeredModels ?? null,
        aliases: config?.platform.aliases ?? {},
      }),
    },
  ],
  exports: [JUNCTION_CONFIG, CLOCK, POD_ID, SECRET_VAULT, UNIT_OF_WORK, DEPLOYMENT_CONFIG, PLUGIN_REGISTRY, TURN_CONTEXT_FETCHER, CALLBACK_CREDENTIALS, CATALOG_CONFIG],
})
export class CoreModule {
  static forRoot(config: JunctionConfig): DynamicModule {
    return { module: CoreModule, providers: [{ provide: JUNCTION_CONFIG, useValue: config }] };
  }
}

import { DeploymentConfigInvalid, loadDeploymentConfig } from '../deployment/application/load.js';
import { fail, type Parsed } from './args.js';
import { bold, print } from './render.js';

/**
 * Loads and validates a deployment config without applying it. Secrets are
 * resolved unless `--no-secrets`, which is what a CI job without access to
 * them runs.
 */
export async function checkConfig(source: string | undefined, parsed: Parsed): Promise<void> {
  const from = source ?? process.env.JUNCTION_DEPLOYMENT_CONFIG ?? fail('config check needs a source: a path, s3://…, ssm:… or aws-sm:…');
  try {
    const config = await loadDeploymentConfig(from, { resolveSecrets: !parsed.flags['no-secrets'] });
    print(bold('valid'));
    const { platform } = config;
    print(
      `  platform ${''.padEnd(31)} ${platform.policies.length} polic(ies), ${Object.keys(platform.credentials).length} credential(s), ` +
        `${platform.offeredModels ? `${platform.offeredModels.length} model(s)` : 'every supported model'}, ${Object.keys(platform.deployments).length} model deployment(s), ` +
        `${Object.keys(platform.aliases).length} alias(es)`,
    );
    print(
      `  defaults ${''.padEnd(31)} ${platform.defaultPolicies ? `${platform.defaultPolicies.length} polic(ies)` : 'the built-in policies'}, ` +
        `${platform.queues.length} queue(s)`,
    );
    print(`  key mode ${platform.keyMode}, for a tenant without its own`);
    print(`  plugins  ${Object.keys(config.plugins).join(', ') || 'none'}`);
    if (config.tenants.length === 0) print('  tenants  every one configured over the API');
    for (const tenant of config.tenants) {
      print(
        `  ${tenant.id.padEnd(24)} ${(tenant.keyMode ?? 'default').padEnd(15)}${tenant.disabled ? ' disabled,' : ''} ${tenant.policies.length} polic(ies), ${tenant.queues.length} queue(s), ` +
          `${Object.keys(tenant.credentials).length} credential(s), ${Object.keys(tenant.deployments).length} model deployment(s), ` +
          `${Object.keys(tenant.compactionPolicies).length} compaction polic(ies)`,
      );
    }
  } catch (error) {
    if (error instanceof DeploymentConfigInvalid) fail(error.message);
    throw error;
  }
}

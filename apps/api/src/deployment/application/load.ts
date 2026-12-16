import { parseDeploymentConfig, type DeploymentConfig, type DeploymentConfigProblem } from '../domain/config.js';
import { awsReaders, loadSource, parseText, resolveReferences, type AwsReaders } from './sources.js';

/** The deployment config as loaded at boot, or null without one. */
export const DEPLOYMENT_CONFIG = Symbol('DeploymentConfig');

export class DeploymentConfigInvalid extends Error {
  constructor(readonly problems: DeploymentConfigProblem[]) {
    super(`The deployment config is invalid:\n${problems.map((problem) => `  ${problem.path || '/'}: ${problem.message}`).join('\n')}`);
  }
}

/**
 * Reads, parses and validates the config, then resolves its secret
 * references. `resolveSecrets: false` checks a config without the
 * secrets being reachable, as CI can.
 */
export async function loadDeploymentConfig(
  source: string,
  options: { env?: NodeJS.ProcessEnv; aws?: () => Promise<AwsReaders>; resolveSecrets?: boolean } = {},
): Promise<DeploymentConfig> {
  let readers: Promise<AwsReaders> | null = null;
  const aws = options.aws ?? (() => (readers ??= awsReaders()));
  const raw = parseText(await loadSource(source, aws));
  const resolved = options.resolveSecrets === false ? raw : await resolveReferences(raw, options.env ?? process.env, aws);
  const parsed = parseDeploymentConfig(resolved, { unresolved: options.resolveSecrets === false });
  if (!parsed.config) throw new DeploymentConfigInvalid(parsed.problems);
  return parsed.config;
}

import { describe, expect, test } from 'bun:test';
import { DeploymentConfigInvalid, loadDeploymentConfig } from '../../src/deployment/application/load.js';
import type { AwsReaders } from '../../src/deployment/application/sources.js';
import { parseDeploymentConfig, queuePolicies } from '../../src/deployment/domain/config.js';

function fakeAws(values: Record<string, string>): () => Promise<AwsReaders> {
  const read = async (name: string) => {
    if (!(name in values)) throw new Error(`no ${name}`);
    return values[name] as string;
  };
  return async () => ({ s3Object: (bucket, key) => read(`s3://${bucket}/${key}`), ssmParameter: read, secret: read });
}

describe('the deployment config', () => {
  test('fills in defaults', () => {
    const parsed = parseDeploymentConfig({ version: 1, tenants: [{ id: 'acme' }] });
    expect(parsed.config).toMatchObject({
      platform: { keyMode: 'byok_preferred', policies: [], defaultPolicies: null },
      tenants: [{ id: 'acme', keyMode: null, disabled: false, policies: [], credentials: {} }],
    });
    expect(parseDeploymentConfig({ version: 1 }).config?.tenants).toEqual([]);
  });

  test("a queue's maxConcurrency is a concurrency policy on its in-flight key; one without it has none", () => {
    const parsed = parseDeploymentConfig({
      version: 1,
      platform: { queues: { billing: { maxConcurrency: 32 }, email: {} } },
      tenants: [{ id: 'acme', queues: { billing: { maxConcurrency: 4 } } }],
    });
    expect(parsed.problems).toEqual([]);
    expect(parsed.config?.platform.queues).toEqual([
      { name: 'billing', maxConcurrency: 32 },
      { name: 'email', maxConcurrency: null },
    ]);
    expect(queuePolicies(parsed.config!.platform.queues)).toEqual([
      { pattern: 'tool-queue::billing::in-flight', capacity: 32, refillAmount: 0, refillPeriodMs: 1_000, returnsOnRelease: true, horizonMs: null },
    ]);
    expect(parsed.config?.tenants?.[0]?.queues).toEqual([{ name: 'billing', maxConcurrency: 4 }]);

    const bad = parseDeploymentConfig({ version: 1, platform: { queues: { 'no spaces': { maxConcurrency: 2 }, billing: { maxConcurrency: 0 }, email: { maxConcurrency: 1.5 } } } });
    expect(bad.problems.map((problem) => problem.path)).toEqual(['/platform/queues/no spaces', '/platform/queues/billing/maxConcurrency', '/platform/queues/email/maxConcurrency']);
  });

  test('reports every problem with a path', () => {
    const parsed = parseDeploymentConfig({
      version: 2,
      platform: { keyMode: 'sometimes' },
      tenants: [
        { id: 'acme', keyMode: 'free', disabled: 'no', policies: [{ pattern: 'globex::llm::*', capacity: 'lots' }] },
        { id: 'acme', credentials: { synthetic: { apiKey: 'x' }, anthropic: {} }, compactionPolicies: { default: { strategy: 'forget' } } },
        { id: 'platform' },
        { id: 'has space' },
      ],
    });
    expect(parsed.problems.map((problem) => problem.path)).toEqual([
      '/version',
      '/tenants/0/keyMode',
      '/tenants/0/disabled',
      '/tenants/0/policies/0/pattern',
      '/tenants/0/policies/0/capacity',
      '/tenants/0/policies/0/refillAmount',
      '/tenants/0/policies/0/refillPeriodMs',
      '/tenants/1/id',
      '/tenants/1/compactionPolicies/default',
      '/tenants/1/credentials/synthetic',
      '/tenants/1/credentials/anthropic',
      '/tenants/2/id',
      '/tenants/3/id',
      '/platform/keyMode',
    ]);
  });

  test('aliases must end at a model and not go round', () => {
    const parsed = parseDeploymentConfig({
      version: 1,
      platform: {
        offeredModels: ['claude-sonnet-5', 'gpt-5', 'llama-9000'],
        deployments: { 'gpt-5-eu': { model: 'gpt-5', provider: 'azure' }, bad: { model: 'claude-sonnet-5', provider: 'azure' } },
        aliases: { a: 'b', b: 'a', old: 'claude-haiku-4-5', 'gpt-5-eu': 'gpt-5', fine: 'gpt-5-eu' },
      },
      tenants: [{ id: 'acme', deployments: { mine: { model: 'gemini-3-pro' } } }],
    });
    expect(parsed.problems.map((problem) => [problem.path, problem.message])).toEqual([
      ['/platform/offeredModels/2', '"llama-9000" is not a supported model'],
      ['/platform/deployments/bad', 'provider: claude-sonnet-5 runs on anthropic or bedrock or caller'],
      // A tenant deploys only what this install offers.
      ['/tenants/0/deployments/mine/model', 'gemini-3-pro is not one of platform.offeredModels'],
      ['/platform/aliases/gpt-5-eu', '"gpt-5-eu" is also a platform model deployment; it cannot be both'],
      ['/platform/aliases/a', 'the aliases from "a" go round in a circle'],
      ['/platform/aliases/b', 'the aliases from "b" go round in a circle'],
      // Supported, but not offered here.
      ['/platform/aliases/old', '"claude-haiku-4-5" is neither a model this install offers nor a platform model deployment'],
    ]);
  });

  test('loads YAML from S3 and resolves env, SSM and Secrets Manager references', async () => {
    const yaml = `
version: 1
tenants:
  - id: acme
    credentials:
      anthropic:
        apiKey: \${env:ACME_ANTHROPIC}
      openai:
        apiKey: \${aws-sm:junction/acme#openai}
      google:
        apiKey: \${ssm:/junction/acme/google}
`;
    const config = await loadDeploymentConfig('s3://configs/junction.yaml', {
      env: { ACME_ANTHROPIC: 'sk-ant-$&-literal' },
      aws: fakeAws({ 's3://configs/junction.yaml': yaml, '/junction/acme/google': 'g-key', 'junction/acme': JSON.stringify({ openai: 'sk-oai' }) }),
    });
    const [acme] = config.tenants;
    expect(acme?.credentials.google?.apiKey).toBe('g-key');
    expect(acme?.credentials.anthropic?.apiKey).toBe('sk-ant-$&-literal');
    expect(acme?.credentials.openai?.apiKey).toBe('sk-oai');
  });

  test('an unset reference fails with where it was, and --no-secrets skips them', async () => {
    const inline = JSON.stringify({ version: 1, tenants: [{ id: 'acme', credentials: { anthropic: { apiKey: '${env:MISSING}' } } }] });
    await expect(loadDeploymentConfig(inline, { env: {} })).rejects.toThrow('/tenants/0/credentials/anthropic/apiKey: ${env:MISSING} is not set.');
    expect((await loadDeploymentConfig(inline, { env: {}, resolveSecrets: false })).tenants).toHaveLength(1);
    await expect(loadDeploymentConfig('{ version: 3 }')).rejects.toBeInstanceOf(DeploymentConfigInvalid);
  });

  test("Bedrock as the service's own AWS identity is the platform's alone; a tenant names a role", () => {
    const parsed = parseDeploymentConfig({
      version: 1,
      platform: {
        credentials: { bedrock: { aws: { region: 'us-east-1' } } },
        deployments: { 'sonnet-aws': { model: 'claude-sonnet-5', provider: 'bedrock', externalModelId: 'us.anthropic.claude-sonnet-5-v1:0' } },
      },
      tenants: [
        { id: 'acme', credentials: { aws: { provider: 'bedrock', aws: { region: 'us-east-1', roleArn: 'arn:aws:iam::123456789012:role/acme' } } } },
        { id: 'globex', credentials: { aws: { provider: 'bedrock', aws: { region: 'us-east-1' } } } },
      ],
    });
    expect(parsed.problems.map((problem) => problem.path)).toEqual(['/tenants/1/credentials/aws']);
  });

  test('a credential holds its key or names a credential lookup the platform defines, never both, and a lookup is the deployment\'s to set', () => {
    const app = { kind: 'callback' as const, url: 'https://app.example/junction/credentials', secret: 'shh' };
    const parsed = parseDeploymentConfig({
      version: 1,
      platform: {
        credentialLookups: { app },
        credentials: { openai: { from: 'app' }, anthropic: { apiKey: 'sk-ant-stored' } },
      },
      tenants: [{ id: 'acme', credentials: { openai: { from: 'app' }, google: { apiKey: 'g-stored' } } }],
    });
    expect(parsed.problems).toEqual([]);
    expect(parsed.config?.platform.credentialLookups).toEqual({ app: { ...app, timeoutMs: 2_000, cacheTtlSec: 300 } });
    expect(parsed.config?.platform.credentials).toEqual({ openai: { from: 'app' }, anthropic: { apiKey: 'sk-ant-stored' } });

    const wrong = parseDeploymentConfig({
      version: 1,
      platform: {
        credentialLookups: {
          app,
          plain: { kind: 'callback', url: 'http://app.example/keys', secret: 'shh' },
          unsigned: { kind: 'callback', url: 'https://app.example/keys' },
          slow: { ...app, timeoutMs: 60_000, cacheTtlSec: -1 },
        },
        credentials: {
          openai: { from: 'nowhere' },
          anthropic: { from: 'app', apiKey: 'sk-both' },
          bedrock: { from: 'app', aws: { region: 'us-east-1', roleArn: 'arn:aws:iam::123456789012:role/x' } },
        },
      },
      tenants: [{ id: 'acme', credentials: { openai: { from: 'https://evil.example/keys' } } }],
    });
    expect(wrong.problems.map((problem) => problem.path).sort()).toEqual(
      [
        '/platform/credentialLookups/plain/url',
        '/platform/credentialLookups/unsigned/secret',
        '/platform/credentialLookups/slow/timeoutMs',
        '/platform/credentialLookups/slow/cacheTtlSec',
        '/platform/credentials/openai',
        '/platform/credentials/anthropic',
        '/platform/credentials/bedrock',
        '/tenants/0/credentials/openai',
      ].sort(),
    );
    // A lookup over plain http is only for a host inside the cluster.
    expect(parseDeploymentConfig({ version: 1, platform: { credentialLookups: { app: { ...app, url: 'http://keys.app.svc.cluster.local/c' } } } }).problems).toEqual([]);
  });
});

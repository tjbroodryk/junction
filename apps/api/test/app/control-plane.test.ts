import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import type { ResolvedPlugin } from '@junction/shared/v1';
import type { ModelInfo, PauseState, ProviderCredential, RateLimitPolicy, ResolvedPolicy, RunDetail, Tenant, UsageSummary } from '@junction/shared/v1';
import type { ModelCatalog } from '../../src/harness/application/model-catalog.js';
import { TEST_URL, closeTestPool, truncateAll } from '../support/database.js';
import { SERVICE_KEY, serviceHeaders } from '../support/service.js';

const NEXT_KEY = 'ck_live_next.1111111111111111111111111111111111111111111111111111111111111111';

/** The control plane over HTTP, against the test database, as the services in front of it would use it. */
describe('the control plane', () => {
  let app: INestApplication;
  let base = '';

  /** As `tenant`, or across the install with null. */
  const call = async <T>(method: string, path: string, tenant: string | null, body?: unknown, key = SERVICE_KEY): Promise<{ status: number; body: T }> => {
    const response = await fetch(`${base}/v1${path}`, {
      method,
      headers: serviceHeaders(tenant ?? undefined, key),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: (text ? JSON.parse(text) : undefined) as T };
  };

  beforeAll(async () => {
    await truncateAll();
    Object.assign(process.env, {
      DATABASE_URL: TEST_URL,
      JUNCTION_SCHEDULER: 'local',
      JUNCTION_EVENT_BUS: 'memory',
      JUNCTION_API_KEY: SERVICE_KEY,
      JUNCTION_API_KEY_NEXT: NEXT_KEY,
      JUNCTION_VAULT: 'postgres',
      JUNCTION_VAULT_KEY: randomBytes(32).toString('base64'),
      // A deployment config listing no tenants: it owns the catalog and the plugins, and every tenant is the API's.
      JUNCTION_DEPLOYMENT_CONFIG: JSON.stringify({
        version: 1,
        platform: {
          // Gemini and Opus are supported but not offered here.
          offeredModels: ['claude-sonnet-5', 'claude-haiku-4-5', 'gpt-5', 'gpt-5-mini', 'jev', 'synthetic-fast'],
          deployments: { 'gpt-5-eu': { model: 'gpt-5', provider: 'azure', externalModelId: 'platform-gpt5', credential: 'azure-eu' } },
          aliases: { 'claude-opus-5': 'claude-sonnet-5', 'gpt-5-old': 'gpt-5', 'legacy-eu': 'gpt-5-eu' },
          defaultPolicies: [
            { pattern: 'github:api', capacity: 5, refillAmount: 1, refillPeriodMs: 1000 },
            { pattern: 'llm::*::*::input-tokens', capacity: 100_000, refillAmount: 1000, refillPeriodMs: 60_000 },
          ],
        },
        plugins: { failover: { kind: 'fallback', models: ['gpt-5', 'claude-haiku-4-5'] } },
      }),
    });
    const { NestFactory } = await import('@nestjs/core');
    const { AppModule } = await import('../../src/app.module.js');
    app = await NestFactory.create(AppModule.forRoot(),{ logger: false });
    app.setGlobalPrefix('v1');
    await app.listen(0);
    base = (await app.getUrl()).replace('[::1]', 'localhost');
  });

  afterAll(async () => {
    await app?.close();
    delete process.env.JUNCTION_DEPLOYMENT_CONFIG;
    delete process.env.JUNCTION_API_KEY_NEXT;
    await closeTestPool();
  });

  test('every request carries the service key, the current one or the next during a rotation', async () => {
    const health = await fetch(`${base}/v1/health`);
    expect(health.status).toBe(200);
    expect((await fetch(`${base}/v1/models`, { headers: { 'junction-tenant': 'keyless' } })).status).toBe(401);
    expect((await call('GET', '/models', 'keyless', undefined, `${SERVICE_KEY}0`)).status).toBe(401);
    expect((await call('GET', '/models', 'rotating', undefined, NEXT_KEY)).status).toBe(200);
    expect((await call('GET', '/tenants', null, undefined, NEXT_KEY)).status).toBe(200);
  });

  test('a tenant route needs the tenant named, an install route refuses one, and the name must be a usable label', async () => {
    expect((await call<{ message: string }>('GET', '/models', null)).body.message).toContain('junction-tenant');
    expect((await call('GET', '/models', null)).status).toBe(422);
    expect((await call('GET', '/tenants', 'acme')).status).toBe(422);
    expect((await call('GET', '/models', 'acme::llm')).status).toBe(422);
    expect((await call<{ message: string }>('GET', '/models', 'platform')).body.message).toContain('reserved');
  });

  test("the install's plugins are listed, from its deployment config", async () => {
    expect((await call<ResolvedPlugin[]>('GET', '/plugins', 'plugins')).body).toEqual([{ name: 'failover', kind: 'fallback', models: ['gpt-5', 'claude-haiku-4-5'] }]);
  });

  test('the catalog is the supported models the config offers, its deployments of them, and aliases to both', async () => {
    const key = 'catalog';
    const listed = (await call<ModelInfo[]>('GET', '/models', key)).body;
    expect(listed.map((m) => m.id).sort()).toEqual(['claude-haiku-4-5', 'claude-sonnet-5', 'gpt-5', 'gpt-5-eu', 'gpt-5-mini', 'jev', 'synthetic-fast']);
    // A retired model is listed under what replaced it.
    expect(listed.find((m) => m.id === 'claude-sonnet-5')?.aliases).toEqual(['claude-opus-5']);
    expect(listed.find((m) => m.id === 'gpt-5')?.aliases).toEqual(['gpt-5-old']);
    // A platform deployment is the supported model, run where the platform says.
    expect(listed.find((m) => m.id === 'gpt-5-eu')).toMatchObject({
      owner: 'platform',
      deploymentOf: 'gpt-5',
      provider: 'azure',
      externalModelId: 'platform-gpt5',
      credential: 'azure-eu',
      contextWindow: 400_000,
      aliases: ['legacy-eu'],
    });

    expect((await call<ModelInfo>('GET', '/models/claude-opus-5', key)).body).toMatchObject({ id: 'claude-sonnet-5', inputCostPerMTok: 2 });
    expect((await call('GET', '/models/gemini-3-pro', key)).status).toBe(404);
    // A tenant's own deployment still wins over an alias of the same id.
    await call('PUT', '/models/gpt-5-old', key, { model: 'gpt-5', provider: 'azure', externalModelId: 'legacy' });
    expect((await call<ModelInfo>('GET', '/models/gpt-5-old', key)).body).toMatchObject({ id: 'gpt-5-old', owner: 'tenant', deploymentOf: 'gpt-5' });
  });

  test('a tenant can only deploy a supported model this install offers, on a provider that hosts it', async () => {
    const key = 'strict';
    const refused = async (body: unknown) => (await call<{ message: string }>('PUT', '/models/mine', key, body)).body.message;
    expect(await refused({ model: 'gpt-4o', provider: 'azure' })).toContain('"gpt-4o" is not a supported model');
    expect(await refused({ model: 'gemini-3-pro' })).toContain('this install does not offer gemini-3-pro');
    expect(await refused({ model: 'claude-sonnet-5', provider: 'azure' })).toContain('claude-sonnet-5 runs on anthropic');
    expect(await refused({ provider: 'openai_compatible', externalModelId: 'llama', contextWindow: 8000 })).toContain('is not a supported model');
  });

  test('a tenant comes into being with the first request naming it; the operator lists, sets and disables it', async () => {
    expect((await call('GET', '/tenants/newcomer', null)).status).toBe(404);
    expect((await call('GET', '/credentials', 'newcomer')).status).toBe(200);
    expect((await call<Tenant>('GET', '/tenants/newcomer', null)).body).toMatchObject({ id: 'newcomer', keyMode: 'byok_preferred', managed: false, disabledAt: null });
    expect((await call<Tenant[]>('GET', '/tenants', null)).body.map((t) => t.id)).toContain('newcomer');

    const disabled = await call<Tenant>('PUT', '/tenants/newcomer', null, { disabled: true });
    expect(disabled.body.disabledAt).not.toBeNull();
    expect((await call('GET', '/credentials', 'newcomer')).status).toBe(403);

    expect((await call<Tenant>('PUT', '/tenants/newcomer', null, { disabled: false, keyMode: 'byok_only' })).body).toMatchObject({ keyMode: 'byok_only', disabledAt: null });
    expect((await call('GET', '/credentials', 'newcomer')).status).toBe(200);
    expect((await call<Tenant>('PUT', '/tenants/newcomer', null, { keyMode: null })).body.keyMode).toBe('byok_preferred');
    // Set before any request names it.
    expect((await call<Tenant>('PUT', '/tenants/early', null, { keyMode: 'platform' })).body).toMatchObject({ id: 'early', keyMode: 'platform' });
    expect((await call('PUT', '/tenants/early', null, { keyMode: 'free' })).status).toBe(422);
  });

  test("a tenant's policies are written under its header, over the config's defaults", async () => {
    const tenantId = 'limits';
    const key = tenantId;
    const policies = '/policies';
    const winner = async (resource: string) => (await call<ResolvedPolicy>('GET', `/policies/resolve?key=${encodeURIComponent(resource)}`, key)).body.policy?.pattern;

    // Nothing of its own yet: the defaults govern it, on its own bucket.
    expect((await call<RateLimitPolicy[]>('GET', '/policies', key)).body.map((p) => [p.pattern, p.layer])).toEqual([
      ['defaults::github:api', 'defaults'],
      ['defaults::llm::*::*::input-tokens', 'defaults'],
    ]);
    expect(await call<ResolvedPolicy>('GET', '/policies/resolve?key=github:api', key)).toMatchObject({
      body: { resourceKey: `${tenantId}::github:api`, policy: { pattern: 'defaults::github:api', layer: 'defaults' }, availableTokens: 5 },
    });

    // An equally specific policy for the tenant wins; a broader one does not.
    expect((await call<RateLimitPolicy>('PUT', policies, key, { pattern: '*', capacity: 1000, refillAmount: 10, refillPeriodMs: 1000 })).status).toBe(200);
    expect(await winner('github:api')).toBe('defaults::github:api');
    expect(await winner('customer:acme')).toBe(`${tenantId}::*`);
    const own = await call<RateLimitPolicy>('PUT', policies, key, { pattern: 'github:api', capacity: 50, refillAmount: 5, refillPeriodMs: 1000 });
    expect(own.body).toMatchObject({ pattern: `${tenantId}::github:api`, layer: 'tenant' });
    expect(await winner('github:api')).toBe(`${tenantId}::github:api`);

    // Its own Bedrock deployment, limited more generously than the default for every model.
    await call('PUT', policies, key, { pattern: 'llm::bedrock::*::input-tokens', capacity: 5_000_000, refillAmount: 50_000, refillPeriodMs: 60_000 });
    expect(await winner('llm::bedrock::sonnet-aws::input-tokens')).toBe(`${tenantId}::llm::bedrock::*::input-tokens`);
    expect(await winner('llm::anthropic::claude-sonnet-5::input-tokens')).toBe('defaults::llm::*::*::input-tokens');

    // A write names its tenant like every tenant route, and a pattern cannot name another owner.
    expect((await call('PUT', policies, null, { pattern: 'github:api', capacity: 1e9, refillAmount: 1e9, refillPeriodMs: 1000 })).status).toBe(422);
    expect((await call('PUT', policies, key, { pattern: 'defaults::github:api', capacity: 1, refillAmount: 1, refillPeriodMs: 1000 })).status).toBe(422);
    expect((await call('PUT', policies, key, { pattern: 'platform::llm::*::*::api-call', capacity: 1, refillAmount: 1, refillPeriodMs: 1000 })).status).toBe(422);
    expect((await call('PUT', policies, key, { pattern: 'globex::github:api', capacity: 1, refillAmount: 1, refillPeriodMs: 1000 })).status).toBe(422);
    // A tenant no request has named yet gets its limits ahead of its first run.
    expect((await call('PUT', policies, 'not-yet', { pattern: 'x:y', capacity: 1, refillAmount: 1, refillPeriodMs: 1000 })).body).toMatchObject({ pattern: 'not-yet::x:y' });

    expect((await call('DELETE', `${policies}?pattern=${encodeURIComponent('github:api')}`, key)).status).toBe(204);
    expect(await winner('github:api')).toBe('defaults::github:api');
    expect((await call<RateLimitPolicy[]>('GET', policies, key)).body.map((p) => p.pattern)).toEqual([
      `${tenantId}::*`,
      `${tenantId}::llm::bedrock::*::input-tokens`,
      'defaults::github:api',
      'defaults::llm::*::*::input-tokens',
    ]);
  });

  test('a credential goes to the vault and never comes back', async () => {
    const key = 'byok';
    const put = await call<ProviderCredential>('PUT', '/credentials/anthropic', key, { apiKey: 'sk-ant-secret' });
    expect(put.status).toBe(200);
    const listed = await call<ProviderCredential[]>('GET', '/credentials', key);
    expect(listed.body.map((c) => c.provider)).toEqual(['anthropic']);
    expect(JSON.stringify(listed.body)).not.toContain('sk-ant-secret');

    const { CredentialResolver } = await import('../../src/credentials/application/credential-resolver.js');
    const resolved = await app.get(CredentialResolver).resolve(key, 'anthropic');
    expect(resolved).toMatchObject({ apiKey: 'sk-ant-secret', source: 'tenant' });

    expect((await call('PUT', '/credentials/synthetic', key, { apiKey: 'x' })).status).toBe(422);
    expect((await call('DELETE', '/credentials/anthropic', key)).status).toBe(204);
    expect((await call<ProviderCredential[]>('GET', '/credentials', key)).body).toEqual([]);
  });

  test('a tenant deploys supported models on its own Azure resources, on named credentials, shadowing the platform\'s', async () => {
    const key = 'azure-shop';
    expect((await call('PUT', '/credentials/azure-eu', key, { provider: 'azure', apiKey: 'az-eu', azureResource: 'shop-eu' })).status).toBe(200);
    expect((await call('PUT', '/credentials/azure-us', key, { provider: 'azure', apiKey: 'az-us', azureResource: 'shop-us' })).status).toBe(200);
    expect((await call('PUT', '/credentials/somewhere', key, { apiKey: 'x' })).status).toBe(422);

    const eu = await call<ModelInfo>('PUT', '/models/gpt-5-mine', key, { model: 'gpt-5', provider: 'azure', externalModelId: 'prod-gpt5', credential: 'azure-eu' });
    // What it can do and costs is gpt-5's; the deployment says only where it runs.
    expect(eu.body).toMatchObject({ id: 'gpt-5-mine', owner: 'tenant', deploymentOf: 'gpt-5', externalModelId: 'prod-gpt5', contextWindow: 400_000, inputCostPerMTok: 1.25 });
    await call('PUT', '/models/gpt-5', key, { model: 'gpt-5', provider: 'azure', externalModelId: 'gpt5-us', credential: 'azure-us' });

    const listed = (await call<ModelInfo[]>('GET', '/models', key)).body;
    expect(listed.filter((m) => m.id === 'gpt-5')).toEqual([expect.objectContaining({ owner: 'tenant', externalModelId: 'gpt5-us' })]);
    // Another tenant sees the supported gpt-5 and none of these.
    const other = 'elsewhere';
    expect((await call<ModelInfo>('GET', '/models/gpt-5', other)).body).toMatchObject({ owner: 'platform', provider: 'openai' });
    expect((await call('GET', '/models/gpt-5-mine', other)).status).toBe(404);

    const { MODEL_CATALOG } = await import('../../src/harness/application/model-catalog.js');
    const { CredentialResolver } = await import('../../src/credentials/application/credential-resolver.js');
    const model = await app.get<ModelCatalog>(MODEL_CATALOG, { strict: false }).require(key, 'gpt-5-mine');
    expect(await app.get(CredentialResolver).resolve(key, model.provider, model.credential)).toMatchObject({ apiKey: 'az-eu', azureResource: 'shop-eu', source: 'tenant' });

    // A pinned version of a supported model is a deployment too.
    expect((await call('PUT', '/models/jev-pinned', key, { model: 'jev', externalModelId: 'jev-1.13.0' })).body).toMatchObject({
      provider: 'typesafe',
      externalModelId: 'jev-1.13.0',
      capabilities: { structuredOnly: true, tools: false },
    });
    expect((await call('DELETE', '/models/gpt-5-mine', key)).status).toBe(204);
    expect((await call('GET', '/models/gpt-5-mine', key)).status).toBe(404);
  });

  test('a tenant runs Claude on its own Bedrock account through a role the service assumes, never as the service', async () => {
    const key = 'aws-shop';
    const refused = async (credential: unknown) => (await call<{ message: string }>('PUT', '/credentials/aws', key, { provider: 'bedrock', ...(credential as object) })).body.message;
    expect(await refused({})).toContain('aws.region');
    expect(await refused({ aws: { region: 'us-east-1' } })).toContain("a tenant's Bedrock credential names an identity");
    expect(await refused({ aws: { region: 'us-east-1', roleArn: 'not-an-arn' } })).toContain('aws.roleArn: an IAM role ARN');
    expect(await refused({ aws: { region: 'us-east-1', accessKeyId: 'AKIA…' } })).toContain('needs its secret access key');
    expect(await refused({ apiKey: 'x', aws: { region: 'us-east-1', roleArn: 'arn:aws:iam::123456789012:role/junction' } })).toContain('not both');
    expect((await call<{ message: string }>('PUT', '/credentials/anthropic', key, { apiKey: 'k', aws: { region: 'us-east-1' } })).body.message).toContain('only a Bedrock credential');

    const aws = { region: 'eu-west-1', roleArn: 'arn:aws:iam::123456789012:role/junction', externalId: 'shop-7' };
    const put = await call<ProviderCredential>('PUT', '/credentials/aws', key, { provider: 'bedrock', aws });
    expect(put.status).toBe(200);
    expect(put.body).toMatchObject({ provider: 'bedrock', aws });

    // Bedrock's id for the model is on record, so naming one is optional.
    expect((await call<ModelInfo>('PUT', '/models/sonnet-aws', key, { model: 'claude-sonnet-5', provider: 'bedrock', credential: 'aws' })).body).toMatchObject({
      externalModelId: 'anthropic.claude-sonnet-5',
    });
    const deployed = await call<ModelInfo>('PUT', '/models/sonnet-aws', key, {
      model: 'claude-sonnet-5',
      provider: 'bedrock',
      externalModelId: 'eu.anthropic.claude-sonnet-5',
      credential: 'aws',
    });
    expect(deployed.body).toMatchObject({ provider: 'bedrock', deploymentOf: 'claude-sonnet-5', externalModelId: 'eu.anthropic.claude-sonnet-5', inputCostPerMTok: 2 });

    const { CredentialResolver } = await import('../../src/credentials/application/credential-resolver.js');
    expect(await app.get(CredentialResolver).resolve(key, 'bedrock', 'aws')).toEqual(
      expect.objectContaining({ provider: 'bedrock', apiKey: '', aws, source: 'tenant' }),
    );

    // Swapping the role for keys stores a secret; swapping back drops it.
    await call('PUT', '/credentials/aws', key, { provider: 'bedrock', apiKey: 'secret-access-key', aws: { region: 'eu-west-1', accessKeyId: 'AKIAEXAMPLE' } });
    expect(await app.get(CredentialResolver).resolve(key, 'bedrock', 'aws')).toMatchObject({ apiKey: 'secret-access-key', aws: { accessKeyId: 'AKIAEXAMPLE' } });
    await call('PUT', '/credentials/aws', key, { provider: 'bedrock', aws });
    expect(await app.get(CredentialResolver).resolve(key, 'bedrock', 'aws')).toMatchObject({ apiKey: '' });
    expect((await call('DELETE', '/credentials/aws', key)).status).toBe(204);
  });

  test('models are listed, and usage starts empty', async () => {
    const models = await call<ModelInfo[]>('GET', '/models', 'reader');
    expect(models.body.some((m) => m.id === 'synthetic-fast')).toBe(true);
    expect((await call<ModelInfo>('GET', '/models/synthetic-fast', 'reader')).body.provider).toBe('synthetic');
    expect((await call<UsageSummary>('GET', '/usage', 'reader')).body).toMatchObject({ calls: 0, costMicros: 0, byModel: [] });
  });

  test('a start repeated with its idempotency key gets the first run back as a replay; the key on another request is a 409', async () => {
    const definition = { kind: 'workflow', schemaVersion: 1, name: 'once', inputSchema: { type: 'object' }, nodes: [{ id: 'v', type: 'value', value: 1 }], output: 'done' };
    const start = (body: Record<string, unknown>, headers: Record<string, string> = {}) =>
      fetch(`${base}/v1/runs`, {
        method: 'POST',
        headers: { ...serviceHeaders('idempotent'), ...headers },
        body: JSON.stringify(body),
      });

    const first = await start({ definition, input: { a: 1 }, idempotencyKey: 'order-1' });
    expect(first.status).toBe(201);
    expect(first.headers.get('idempotent-replayed')).toBeNull();
    const run = (await first.json()) as RunDetail;

    // The header names the same key; the default priority sent outright is the same request.
    const again = await start({ definition, input: { a: 1 }, priority: 0 }, { 'idempotency-key': 'order-1' });
    expect(again.status).toBe(200);
    expect(again.headers.get('idempotent-replayed')).toBe('true');
    expect(((await again.json()) as RunDetail).id).toBe(run.id);

    const other = await start({ definition, input: { a: 2 }, idempotencyKey: 'order-1' });
    expect(other.status).toBe(409);
    expect(((await other.json()) as { message: string }).message).toContain(run.id);

    expect((await start({ definition, input: { a: 1 }, idempotencyKey: 'order-1' }, { 'idempotency-key': 'order-2' })).status).toBe(422);
    expect((await start({ definition, input: { a: 1 } }, { 'idempotency-key': 'order-2' })).status).toBe(201);
  });

  test("the operator pauses and resumes a tenant's runs, one no request has named yet included; a request for the tenant can't", async () => {
    const id = 'pausable';
    expect((await call<PauseState>('POST', `/tenants/${id}/pause`, null, { reason: 'incident' })).body).toMatchObject({ paused: true, reason: 'incident' });
    expect((await call<PauseState>('GET', `/tenants/${id}/pause`, null)).body.paused).toBe(true);
    expect((await call('POST', `/tenants/${id}/pause`, id, {})).status).toBe(422);
    expect((await call<PauseState>('POST', '/tenants/not-seen-yet/pause', null, {})).body.paused).toBe(true);

    expect((await call<PauseState>('POST', `/tenants/${id}/resume`, null)).body.paused).toBe(false);
    expect((await call<{ cancelled: number }>('POST', `/tenants/${id}/cancel`, null, {})).body.cancelled).toBe(0);
  });
});

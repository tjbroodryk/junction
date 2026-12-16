import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import type { ModelInfo, ProviderCredential, RateLimitPolicy, StoredCompactionPolicy, Tenant } from '@junction/shared/v1';
import { TEST_URL, closeTestPool, testDb, truncateAll } from '../support/database.js';
import { SERVICE_KEY, serviceHeaders } from '../support/service.js';
import { sql } from 'drizzle-orm';

/** A deployment whose tenants' settings come from a config file, booted twice: once as written, once changed. */
describe('a deployment config', () => {
  let file = '';
  let app: INestApplication | null = null;
  let base = '';

  /** As `tenant`, or across the install with null. */
  const call = async <T>(method: string, path: string, tenant: string | null, body?: unknown): Promise<{ status: number; body: T }> => {
    const response = await fetch(`${base}/v1${path}`, {
      method,
      headers: serviceHeaders(tenant ?? undefined),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: (text ? JSON.parse(text) : undefined) as T };
  };

  const boot = async (yaml: string) => {
    await app?.close();
    await writeFile(file, yaml);
    const { NestFactory } = await import('@nestjs/core');
    const { AppModule } = await import('../../src/app.module.js');
    app = await NestFactory.create(AppModule.forRoot(),{ logger: false });
    app.setGlobalPrefix('v1');
    await app.listen(0);
    base = (await app.getUrl()).replace('[::1]', 'localhost');
  };

  beforeAll(async () => {
    await truncateAll();
    file = join(await mkdtemp(join(tmpdir(), 'junction-config-')), 'junction.yaml');
    Object.assign(process.env, {
      DATABASE_URL: TEST_URL,
      JUNCTION_SCHEDULER: 'local',
      JUNCTION_EVENT_BUS: 'memory',
      JUNCTION_API_KEY: SERVICE_KEY,
      JUNCTION_VAULT: 'postgres',
      JUNCTION_VAULT_KEY: randomBytes(32).toString('base64'),
      JUNCTION_DEPLOYMENT_CONFIG: file,
      TEST_ACME_ANTHROPIC: 'sk-ant-from-env',
    });
  });

  afterAll(async () => {
    await app?.close();
    delete process.env.JUNCTION_DEPLOYMENT_CONFIG;
    await closeTestPool();
  });

  test('applies on boot, and the API refuses to change what it owns, and only that', async () => {
    await boot(`
version: 1
platform:
  keyMode: platform
  policies:
    - { pattern: "llm::anthropic::*::api-call", capacity: 50, refillAmount: 5, refillPeriodMs: 1000 }
  defaultPolicies:
    - { pattern: "github:api", capacity: 5, refillAmount: 1, refillPeriodMs: 1000 }
  credentials:
    azure-eu: { provider: azure, apiKey: "platform-az", azureResource: "plat-eu" }
  deployments:
    gpt-5-eu: { model: gpt-5, provider: azure, externalModelId: gpt5-prod, credential: azure-eu }
plugins:
  eu-failover: { kind: fallback, models: [gpt-5-eu] }
tenants:
  - id: acme
    keyMode: byok_only
    policies:
      - { pattern: "customer:*", capacity: 10, refillAmount: 1, refillPeriodMs: 1000 }
    credentials:
      anthropic: { apiKey: "\${env:TEST_ACME_ANTHROPIC}" }
    deployments:
      jev-strict: { model: jev, externalModelId: jev-1.13.0 }
    compactionPolicies:
      default: { strategy: truncate, keepRecent: 4 }
  - id: globex
    disabled: true
`);
    expect((await call<Tenant[]>('GET', '/tenants', null)).body.map((t) => [t.id, t.keyMode, t.managed, t.disabledAt !== null])).toEqual([
      ['acme', 'byok_only', true, false],
      ['globex', 'platform', true, true],
    ]);

    // Its own, then the defaults every tenant falls back to.
    expect((await call<RateLimitPolicy[]>('GET', '/policies', 'acme')).body.map((p) => [p.pattern, p.layer])).toEqual([
      ['acme::customer:*', 'tenant'],
      ['defaults::github:api', 'defaults'],
    ]);
    expect((await call<ProviderCredential[]>('GET', '/credentials', 'acme')).body.map((c) => c.provider)).toEqual(['anthropic']);
    expect((await call<StoredCompactionPolicy[]>('GET', '/compaction-policies', 'acme')).body.map((p) => p.name)).toEqual(['default']);
    const models = (await call<ModelInfo[]>('GET', '/models', 'acme')).body;
    expect(models.find((m) => m.id === 'gpt-5-eu')).toMatchObject({ owner: 'platform', deploymentOf: 'gpt-5', credential: 'azure-eu' });
    expect(models.find((m) => m.id === 'jev-strict')).toMatchObject({ owner: 'tenant', deploymentOf: 'jev', capabilities: { structuredOnly: true } });
    expect((await call<{ name: string }[]>('GET', '/plugins', 'acme')).body.map((plugin) => plugin.name)).toEqual(['eu-failover']);
    expect((await call('GET', '/credentials', 'globex')).status).toBe(403);
    const platform = await testDb().execute(sql`SELECT pattern FROM rate_limit_policy WHERE owner = 'platform'`);
    expect(platform.rows).toEqual([{ pattern: 'platform::llm::anthropic::*::api-call' }]);

    // The file owns acme's settings; the operator's routes are closed for it too.
    expect((await call('PUT', '/models/mine', 'acme', { model: 'gpt-5', provider: 'azure' })).status).toBe(403);
    expect((await call('PUT', '/policies', 'acme', { pattern: 'x:*', capacity: 1, refillAmount: 1, refillPeriodMs: 1000 })).status).toBe(403);
    expect((await call('PUT', '/credentials/openai', 'acme', { apiKey: 'x' })).status).toBe(403);
    expect((await call('PUT', '/compaction-policies/other', 'acme', { policy: { strategy: 'truncate' } })).status).toBe(403);
    expect((await call('PUT', '/tenants/acme', null, { keyMode: 'platform' })).status).toBe(403);

    // A tenant it does not list is the API's: created by its first request, its settings written over the API.
    expect((await call<Tenant>('GET', '/tenants/initech', null)).status).toBe(404);
    expect((await call('PUT', '/credentials/openai', 'initech', { apiKey: 'sk-initech' })).status).toBe(200);
    expect((await call<Tenant>('GET', '/tenants/initech', null)).body).toMatchObject({ keyMode: 'platform', managed: false });
  });

  test('a changed file is applied on the next boot: what it leaves out goes, a tenant it drops is released to the API', async () => {
    await boot(`
version: 1
tenants:
  - id: acme
    keyMode: byok_only
`);
    // No `defaultPolicies` any more: the built-in defaults, and none of acme's own.
    expect((await call<RateLimitPolicy[]>('GET', '/policies', 'acme')).body.map((p) => [p.pattern, p.layer])).toEqual([
      ['defaults::*', 'defaults'],
      ['defaults::llm::*::*::api-call', 'defaults'],
      ['defaults::llm::*::*::input-tokens', 'defaults'],
      ['defaults::llm::*::*::output-tokens', 'defaults'],
    ]);
    expect((await call<ProviderCredential[]>('GET', '/credentials', 'acme')).body).toEqual([]);
    expect((await call<StoredCompactionPolicy[]>('GET', '/compaction-policies', 'acme')).body).toEqual([]);
    const models = (await call<ModelInfo[]>('GET', '/models', 'acme')).body.map((m) => m.id);
    expect(models).not.toContain('gpt-5-eu');
    expect(models).not.toContain('jev-strict');
    expect(models).toContain('jev');

    // Released, not disabled: back to the defaults and let in, its settings the API's again.
    expect((await call<Tenant>('GET', '/tenants/globex', null)).body).toMatchObject({ keyMode: 'byok_preferred', managed: false, disabledAt: null });
    expect((await call('GET', '/credentials', 'globex')).status).toBe(200);
    expect((await call('PUT', '/credentials/openai', 'globex', { apiKey: 'sk-globex' })).status).toBe(200);
    // One the file never listed keeps what the API gave it.
    expect((await call<ProviderCredential[]>('GET', '/credentials', 'initech')).body.map((c) => c.name)).toEqual(['openai']);
    expect((await testDb().execute(sql`SELECT count(*)::int AS n FROM secret`)).rows).toEqual([{ n: 2 }]);
  });

  test('booting again with the same file changes nothing', async () => {
    const before = (await testDb().execute(sql`SELECT applied_at FROM deployment_config`)).rows;
    await boot(`
version: 1
tenants:
  - id: acme
    keyMode: byok_only
`);
    expect((await testDb().execute(sql`SELECT applied_at FROM deployment_config`)).rows).toEqual(before);
  });
});

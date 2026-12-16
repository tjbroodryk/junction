import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import type { CredentialLookupAnswer, CredentialLookupRequest } from '@junction/shared/v1';
import { sql } from 'drizzle-orm';
import { CredentialResolver } from '../../src/credentials/application/credential-resolver.js';
import { CallbackCredentials } from '../../src/credentials/infrastructure/callback-credentials.js';
import { MissingProviderCredential } from '../../src/kernel/index.js';
import { MemorySecretVault } from '../../src/credentials/infrastructure/memory/memory-secret-vault.js';
import { PgUnitOfWork } from '../../src/database/unit-of-work.js';
import type { DeploymentConfig } from '../../src/deployment/domain/config.js';
import { PostgresCredentialStore } from '../../src/credentials/infrastructure/postgres/postgres-credential-store.js';
import { MemoryEventBus } from '../../src/event-bus/infrastructure/memory/memory-event-bus.js';
import { TenantDirectory } from '../../src/tenancy/application/tenant-directory.js';
import { PostgresTenantStore } from '../../src/tenancy/infrastructure/postgres/postgres-tenant-store.js';
import { closeTestPool, seedTenant, testDb, truncateAll } from '../support/database.js';

/** The order a key is chosen in, against Postgres: the tenant's, unless byok_only then the platform's, then the environment's. */
describe('credential resolution', () => {
  const vault = new MemorySecretVault();
  // What the lookup `app` answers, per tenant: a key and whose it is, or nothing (404).
  let answers: Record<string, CredentialLookupAnswer> = {};
  const asked: CredentialLookupRequest[] = [];
  const callbacks = new CallbackCredentials(
    { app: { kind: 'callback', url: 'https://app.example/junction/credentials', secret: 'shh', timeoutMs: 2_000, cacheTtlSec: 0 } },
    {
      fetch: (async (_url: string, init: RequestInit) => {
        const request = JSON.parse(String(init.body)) as CredentialLookupRequest;
        asked.push(request);
        const answer = answers[request.tenantId];
        return answer ? Response.json(answer) : new Response('{}', { status: 404 });
      }) as never,
    },
  );
  const resolver = (envProviderKeys: Record<string, string> = {}, deployment: DeploymentConfig | null = null) => {
    const uow = new PgUnitOfWork(testDb() as never);
    const bus = new MemoryEventBus();
    const directory = new TenantDirectory(new PostgresTenantStore(uow), bus, bus);
    return new CredentialResolver(new PostgresCredentialStore(uow), directory, vault, callbacks, { envProviderKeys } as never, deployment);
  };
  const lookedUp = async (row: { id: string; tenantId: string | null; name: string; provider: string }) => {
    await testDb().execute(sql`
      INSERT INTO provider_credential (id, tenant_id, name, provider, source, source_name, headers)
      VALUES (${row.id}, ${row.tenantId}, ${row.name}, ${row.provider}, 'callback', 'app', '{"x-team": "core"}'::jsonb)
    `);
  };

  const credential = async (row: { id: string; tenantId: string | null; name: string; provider: string; secret: string; disabled?: boolean }) => {
    const ref = await vault.put(row.id as never, row.secret);
    await testDb().execute(sql`
      INSERT INTO provider_credential (id, tenant_id, name, provider, secret_vault, secret_name, disabled_at)
      VALUES (${row.id}, ${row.tenantId}, ${row.name}, ${row.provider}, ${ref.vault}, ${ref.name}, ${row.disabled ? new Date().toISOString() : null}::timestamptz)
    `);
  };

  beforeEach(async () => {
    await truncateAll();
    answers = {};
    asked.length = 0;
  });
  afterAll(closeTestPool);

  test('a platform credential from a lookup asks it for each tenant, told the run, and the key is whoever the lookup says', async () => {
    const acme = await seedTenant('acme', 'byok_preferred');
    const globex = await seedTenant('globex', 'byok_preferred');
    await lookedUp({ id: 'pc_platform', tenantId: null, name: 'anthropic', provider: 'anthropic' });
    answers = { acme: { apiKey: 'sk-acme', headers: { 'x-gateway': 'g1' } }, globex: { apiKey: 'sk-ours', payer: 'platform' } };

    const forAcme = await resolver().resolve(acme, 'anthropic', null, { runId: 'run_1', rootRunId: 'run_0' });
    expect(forAcme).toMatchObject({ apiKey: 'sk-acme', source: 'tenant', headers: { 'x-team': 'core', 'x-gateway': 'g1' }, callback: { cached: false } });
    expect(await resolver().resolve(globex, 'anthropic')).toMatchObject({ apiKey: 'sk-ours', source: 'platform' });
    expect(asked).toEqual([
      { tenantId: 'acme', provider: 'anthropic', credential: 'anthropic', runId: 'run_1', rootRunId: 'run_0' },
      { tenantId: 'globex', provider: 'anthropic', credential: 'anthropic' },
    ]);
  });

  test("stored and looked-up credentials mix: a tenant's own stored key over the platform's lookup, the lookup for the rest", async () => {
    const acme = await seedTenant('acme', 'byok_preferred');
    const globex = await seedTenant('globex', 'byok_preferred');
    await lookedUp({ id: 'pc_platform', tenantId: null, name: 'anthropic', provider: 'anthropic' });
    await credential({ id: 'pc_acme', tenantId: acme, name: 'anthropic', provider: 'anthropic', secret: 'sk-acme-stored' });
    answers = { globex: { apiKey: 'sk-globex-looked-up' } };
    expect(await resolver().resolve(acme, 'anthropic')).toMatchObject({ apiKey: 'sk-acme-stored', source: 'tenant' });
    expect((await resolver().resolve(acme, 'anthropic')).callback).toBeUndefined();
    expect(await resolver().resolve(globex, 'anthropic')).toMatchObject({ apiKey: 'sk-globex-looked-up', source: 'tenant' });
    expect(asked.map((request) => request.tenantId)).toEqual(['globex']);
  });

  test("a byok_only tenant may use a platform lookup's key only when the lookup says it is the tenant's", async () => {
    const tenantId = await seedTenant('acme', 'byok_only');
    await lookedUp({ id: 'pc_platform', tenantId: null, name: 'anthropic', provider: 'anthropic' });
    answers = { acme: { apiKey: 'sk-acme' } };
    expect(await resolver().resolve(tenantId, 'anthropic')).toMatchObject({ apiKey: 'sk-acme', source: 'tenant' });
    answers = { acme: { apiKey: 'sk-ours', payer: 'platform' } };
    await expect(resolver().resolve(tenantId, 'anthropic')).rejects.toThrow('byok_only');
  });

  test("a lookup with no key for the tenant is a missing credential, as a missing stored key is", async () => {
    const tenantId = await seedTenant('acme', 'byok_preferred');
    await lookedUp({ id: 'pc_own', tenantId, name: 'anthropic', provider: 'anthropic' });
    await expect(resolver().resolve(tenantId, 'anthropic')).rejects.toBeInstanceOf(MissingProviderCredential);
  });

  test("the tenant's own credential, over the platform's of the same name", async () => {
    const tenantId = await seedTenant('ten_a', 'byok_preferred');
    await credential({ id: 'pc_platform', tenantId: null, name: 'anthropic', provider: 'anthropic', secret: 'sk-platform' });
    await credential({ id: 'pc_own', tenantId, name: 'anthropic', provider: 'anthropic', secret: 'sk-own' });
    expect(await resolver().resolve(tenantId, 'anthropic')).toMatchObject({ apiKey: 'sk-own', source: 'tenant' });
  });

  test("the platform's when the tenant has none, or only a disabled one", async () => {
    const tenantId = await seedTenant('ten_a', 'byok_preferred');
    await credential({ id: 'pc_platform', tenantId: null, name: 'anthropic', provider: 'anthropic', secret: 'sk-platform' });
    expect(await resolver().resolve(tenantId, 'anthropic')).toMatchObject({ apiKey: 'sk-platform', source: 'platform' });
    await credential({ id: 'pc_own', tenantId, name: 'anthropic', provider: 'anthropic', secret: 'sk-own', disabled: true });
    expect(await resolver().resolve(tenantId, 'anthropic')).toMatchObject({ apiKey: 'sk-platform', source: 'platform' });
  });

  test("never another tenant's", async () => {
    const tenantId = await seedTenant('ten_a', 'byok_preferred');
    await seedTenant('ten_b', 'byok_preferred');
    await credential({ id: 'pc_b', tenantId: 'ten_b', name: 'anthropic', provider: 'anthropic', secret: 'sk-b' });
    expect(await resolver({ anthropic: 'sk-env' }).resolve(tenantId, 'anthropic')).toMatchObject({ apiKey: 'sk-env', source: 'platform' });
  });

  test('a byok_only tenant with none of its own is refused, not charged to the platform', async () => {
    const tenantId = await seedTenant('ten_a', 'byok_only');
    await credential({ id: 'pc_platform', tenantId: null, name: 'anthropic', provider: 'anthropic', secret: 'sk-platform' });
    await expect(resolver({ anthropic: 'sk-env' }).resolve(tenantId, 'anthropic')).rejects.toThrow('byok_only');
  });

  test("a tenant without a key mode of its own has the install's", async () => {
    const tenantId = await seedTenant('acme', null);
    await credential({ id: 'pc_platform', tenantId: null, name: 'anthropic', provider: 'anthropic', secret: 'sk-platform' });
    const strict = { platform: { keyMode: 'byok_only' } } as DeploymentConfig;
    await expect(resolver({}, strict).resolve(tenantId, 'anthropic')).rejects.toThrow('byok_only');
    expect(await resolver().resolve(tenantId, 'anthropic')).toMatchObject({ apiKey: 'sk-platform', source: 'platform' });
  });

  test('a credential of that name for another provider is an error, not a silent fallback', async () => {
    const tenantId = await seedTenant('ten_a', 'byok_preferred');
    await credential({ id: 'pc_own', tenantId, name: 'shared', provider: 'openai', secret: 'sk-openai' });
    await expect(resolver().resolve(tenantId, 'anthropic', 'shared')).rejects.toThrow('is for openai, not anthropic');
  });
});

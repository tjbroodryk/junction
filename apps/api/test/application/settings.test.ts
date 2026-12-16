import { describe, expect, test } from 'bun:test';
import { CredentialService } from '../../src/credentials/application/credential.service.js';
import { MemoryCredentialStore } from '../../src/credentials/infrastructure/memory/memory-credential-store.js';
import { MemorySecretVault } from '../../src/credentials/infrastructure/memory/memory-secret-vault.js';
import { MemoryUnitOfWork } from '../../src/database/memory-unit-of-work.js';
import { MemoryEventBus } from '../../src/event-bus/infrastructure/memory/memory-event-bus.js';
import { ActionNotPermitted, InvariantViolation, NotFound } from '../../src/kernel/index.js';
import { ModelDeployments } from '../../src/models/application/model-deployments.js';
import { MemoryModelDeploymentStore } from '../../src/models/infrastructure/memory/memory-model-deployment-store.js';
import { TenantDirectory } from '../../src/tenancy/application/tenant-directory.js';
import { TenantSettings } from '../../src/tenancy/application/tenant-settings.js';
import { MemoryTenantStore } from '../../src/tenancy/infrastructure/memory/memory-tenant-store.js';

/** The settings use cases on the memory stores: the rules are the application's, not Postgres's. */
describe('tenant settings', () => {
  const world = () => {
    const store = new MemoryTenantStore();
    const bus = new MemoryEventBus();
    const directory = new TenantDirectory(store, bus, bus);
    return { store, settings: new TenantSettings(store, directory, new MemoryUnitOfWork(), null) };
  };

  test('a change is checked, written to a tenant no request has named yet, and read back', async () => {
    const { settings } = world();
    await expect(settings.update('acme', { keyMode: 'whatever' as never })).rejects.toBeInstanceOf(InvariantViolation);
    expect(await settings.update('acme', { keyMode: 'byok_only', disabled: true })).toMatchObject({ id: 'acme', keyMode: 'byok_only' });
    expect((await settings.get('acme')).disabledAt).not.toBeNull();
    expect(settings.defaultKeyMode).toBe('byok_preferred');
    await expect(settings.get('globex')).rejects.toBeInstanceOf(NotFound);
  });

  test('a tenant the deployment config manages is refused', async () => {
    const { store, settings } = world();
    await store.ensure('acme');
    await store.manage(['acme']);
    await expect(settings.update('acme', { disabled: true })).rejects.toBeInstanceOf(ActionNotPermitted);
  });
});

describe('model deployments', () => {
  const models = (offered: string[] | null = null) => new ModelDeployments(new MemoryModelDeploymentStore(), { offered, aliases: {} });

  test("a tenant's deployment shadows the supported model of its id, for that tenant alone", async () => {
    const catalog = models();
    const [first] = await catalog.list(null);
    const id = first!.id;
    await catalog.put('acme', id, { model: id, externalModelId: 'pinned-1' });
    expect(await catalog.require('acme', id)).toMatchObject({ owner: 'tenant', externalModelId: 'pinned-1' });
    expect((await catalog.require('globex', id)).owner).not.toBe('tenant');
    await catalog.remove('acme', id);
    await expect(catalog.remove('acme', id)).rejects.toBeInstanceOf(NotFound);
  });

  test('a tenant cannot deploy a model this install does not offer', async () => {
    const all = await models().list(null);
    const [offered, other] = [all[0]!.id, all[1]!.id];
    await expect(models([offered]).put('acme', 'mine', { model: other })).rejects.toBeInstanceOf(InvariantViolation);
  });
});

describe('credentials', () => {
  test('the key goes to the vault and never back; a bad name or provider is refused', async () => {
    const store = new MemoryCredentialStore();
    const vault = new MemorySecretVault();
    const credentials = new CredentialService(store, vault, null);
    const stored = await credentials.put('acme', 'anthropic', { apiKey: ' sk-ant ' });
    expect(stored).toMatchObject({ name: 'anthropic', provider: 'anthropic', source: 'vault' });
    expect(JSON.stringify(stored)).not.toContain('sk-ant');
    expect(await vault.read({ vault: stored.secretVault, name: stored.secretName } as never)).toBe('sk-ant');
    await expect(credentials.put('acme', 'Bad Name', { apiKey: 'x' })).rejects.toThrow('not a usable credential name');
    await expect(credentials.put('acme', 'mine', { apiKey: 'x' })).rejects.toThrow('Say which provider');
    expect(await credentials.remove('acme', 'anthropic')).toBe(true);
    expect(await credentials.list('acme')).toEqual([]);
  });
});

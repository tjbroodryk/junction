import { describe, expect, test } from 'bun:test';
import { MemoryEventBus } from '../../src/event-bus/infrastructure/memory/memory-event-bus.js';
import { TenantId } from '../../src/kernel/index.js';
import { TenantDirectory, TENANT_CACHE_TTL_MS } from '../../src/tenancy/application/tenant-directory.js';
import { MemoryTenantStore } from '../../src/tenancy/infrastructure/memory/memory-tenant-store.js';

/** The memory store, counting the reads the directory makes of it. */
class CountingTenantStore extends MemoryTenantStore {
  reads = 0;

  override ensure(id: string) {
    this.reads += 1;
    return super.ensure(id);
  }
}

function world() {
  const tenants = new CountingTenantStore();
  const bus = new MemoryEventBus();
  const directory = new TenantDirectory(tenants, bus, bus);
  const disable = (id: string) => tenants.tenants.set(id, { ...tenants.tenants.get(id)!, disabledAt: new Date() });
  return { rows: tenants.tenants, directory, disable, reads: () => tenants.reads };
}

describe('the tenant directory', () => {
  test('writes a tenant the first time it is named, and reads it once however many requests name it', async () => {
    const { rows, directory, reads } = world();
    await Promise.all(Array.from({ length: 10 }, () => directory.resolve(TenantId.from('acme'))));
    await directory.resolve(TenantId.from('acme'));
    expect(reads()).toBe(1);
    expect(rows.has('acme')).toBe(true);
  });

  test("drops a tenant when it changes, and no one else's", async () => {
    const { directory, disable, reads } = world();
    await directory.resolve(TenantId.from('acme'));
    await directory.resolve(TenantId.from('globex'));

    disable('acme');
    await directory.changed(['acme']);
    expect((await directory.resolve(TenantId.from('acme'))).disabledAt).not.toBeNull();
    await directory.resolve(TenantId.from('globex'));
    expect(reads()).toBe(3);
  });

  test('a change heard while a tenant is being read drops what that read brings back', async () => {
    const { directory, disable } = world();
    const inFlight = directory.resolve(TenantId.from('acme'));
    disable('acme');
    await directory.changed(['acme']);
    expect((await inFlight).disabledAt).toBeNull();
    expect((await directory.resolve(TenantId.from('acme'))).disabledAt).not.toBeNull();
  });

  test('reads again once held past the TTL, for a pod that missed the change', async () => {
    const { directory, disable } = world();
    const now = Date.now();
    await directory.resolve(TenantId.from('acme'), now);
    disable('acme');
    expect((await directory.resolve(TenantId.from('acme'), now + TENANT_CACHE_TTL_MS - 1)).disabledAt).toBeNull();
    expect((await directory.resolve(TenantId.from('acme'), now + TENANT_CACHE_TTL_MS)).disabledAt).not.toBeNull();
  });

  test('a label that cannot be a tenant is refused before anything is read', () => {
    expect(() => TenantId.from('acme::llm')).toThrow();
    expect(() => TenantId.from('platform')).toThrow('reserved');
    expect(() => TenantId.from('')).toThrow();
  });
});

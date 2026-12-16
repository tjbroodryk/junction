import { Inject, Injectable } from '@nestjs/common';
import { EVENT_BUS, EVENT_PUBLISHER, type EventBus, type EventPublisher } from '../../event-bus/application/event-bus.js';
import type { TenantId } from '../../kernel/index.js';
import type { TenantRecord } from '../domain/tenant.js';
import { TENANT_STORE, type TenantStore } from './tenant-store.js';

/** A tenant's row changed: pods drop what they hold for it. The event's `key` is the tenant. A signal, never stored. */
export const TENANTS_CHANGED = 'tenancy.tenants_changed';

/**
 * How long a pod trusts a tenant it has read without hearing otherwise. The
 * signal is what normally ends it; this bounds how long a disabled tenant
 * keeps working on a pod that missed one.
 */
export const TENANT_CACHE_TTL_MS = 30_000;

/** A tenant can be one end user, so there may be very many; past this the oldest read goes first. */
const MAX_TENANTS = 100_000;

interface Held {
  tenant: Promise<TenantRecord>;
  until: number;
}

/**
 * The tenant behind each request, held per pod, and written the first time
 * a request names it.
 *
 * Every request names one, and the row behind it changes only when the
 * deployment config or `PUT /v1/tenants/{id}` changes its settings. Whoever
 * makes those writes calls `changed` after, which signals `TENANTS_CHANGED`
 * once they commit, and every pod forgets those tenants. Reads of one tenant
 * in flight together share the read.
 */
@Injectable()
export class TenantDirectory {
  private readonly held = new Map<string, Held>();

  constructor(
    @Inject(TENANT_STORE) private readonly tenants: TenantStore,
    @Inject(EVENT_BUS) bus: EventBus,
    @Inject(EVENT_PUBLISHER) private readonly events: EventPublisher,
  ) {
    bus.subscribe({
      name: 'tenants',
      delivery: 'broadcast',
      topics: [TENANTS_CHANGED],
      handle: (event) => {
        this.held.delete(event.key ?? event.tenantId);
      },
      // Changes may have gone unheard: read everything afresh.
      resync: () => this.held.clear(),
    });
  }

  resolve(id: TenantId, now = Date.now()): Promise<TenantRecord> {
    const held = this.held.get(id.value);
    if (held && held.until > now) return held.tenant;
    const entry: Held = { tenant: this.tenants.ensure(id.value), until: now + TENANT_CACHE_TTL_MS };
    this.held.delete(id.value);
    if (this.held.size >= MAX_TENANTS) this.held.delete(this.held.keys().next().value as string);
    this.held.set(id.value, entry);
    entry.tenant.catch(() => {
      if (this.held.get(id.value) === entry) this.held.delete(id.value);
    });
    return entry.tenant;
  }

  /** After the change commits, every pod drops these tenants. */
  async changed(tenantIds: readonly string[]): Promise<void> {
    await this.events.signal(tenantIds.map((tenantId) => ({ type: TENANTS_CHANGED, tenantId, key: tenantId, payload: {} })));
  }
}

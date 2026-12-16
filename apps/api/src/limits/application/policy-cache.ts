import { Inject, Injectable } from '@nestjs/common';
import { EVENT_BUS, EVENT_PUBLISHER, type EventBus, type EventPublisher } from '../../event-bus/application/event-bus.js';
import type { KeyPolicy } from '../domain/gcra.js';
import { DEFAULTS_OWNER, PLATFORM_OWNER, ownerOf } from '../domain/resource-key.js';
import { POLICY_STORE, type PolicyStore } from './policy-store.js';

/**
 * An owner's policies changed: pods drop the policies they hold for it. The
 * event's `key` is the owner (a tenant id, `platform` or `defaults`); its
 * `tenantId` is that tenant, or `platform` for the other two. A signal,
 * never stored.
 */
export const POLICIES_CHANGED = 'limits.policies_changed';

/**
 * How long a pod trusts a key's policy without hearing otherwise. The signal
 * is what normally ends it; this bounds how long a pod that missed one goes
 * on enforcing the old limit.
 */
export const POLICY_CACHE_TTL_MS = 30_000;

/** Keys, not policies: one entry per key a take has named. */
const MAX_KEYS = 50_000;

interface Held {
  /** Null: the key has no policy, and is unpoliced. */
  policy: KeyPolicy | null;
  until: number;
}

/**
 * Each key's governing policy, held per pod, for a store that cannot match
 * policies where it books (Redis). The match is still `governingPolicy`'s,
 * read from Postgres a batch of keys at a time, so a take and
 * `GET /v1/policies/resolve` cannot disagree on which pattern wins.
 *
 * Whoever writes policies calls `changed` after, which signals
 * `POLICIES_CHANGED` once the write commits. A tenant's own owner drops that
 * tenant's keys; `platform` or `defaults` drop everything, since either can
 * govern any key. A read in flight when a change lands may have read the old
 * row, so it is not held.
 */
@Injectable()
export class PolicyCache {
  private readonly held = new Map<string, Held>();
  /** Moved on by every change, so a read that straddled one is not held. */
  private generation = 0;

  constructor(
    @Inject(POLICY_STORE) private readonly policies: PolicyStore,
    @Inject(EVENT_BUS) bus: EventBus,
    @Inject(EVENT_PUBLISHER) private readonly events: EventPublisher,
  ) {
    bus.subscribe({
      name: 'rate-limit-policies',
      delivery: 'broadcast',
      topics: [POLICIES_CHANGED],
      handle: (event) => this.forget(event.key ?? PLATFORM_OWNER),
      // Changes may have gone unheard: read everything afresh.
      resync: () => this.forget(PLATFORM_OWNER),
    });
  }

  /** The policed among `keys`, with their policies; a key left out has none. */
  async lookup(keys: readonly string[], now = Date.now()): Promise<Map<string, KeyPolicy>> {
    const found = new Map<string, KeyPolicy>();
    const missing: string[] = [];
    for (const key of new Set(keys)) {
      const held = this.held.get(key);
      if (!held || held.until <= now) {
        missing.push(key);
        continue;
      }
      if (held.policy) found.set(key, held.policy);
    }
    if (missing.length === 0) return found;

    const generation = this.generation;
    const read = await this.policies.governing(missing);
    const keep = generation === this.generation;
    for (const key of missing) {
      const policy = read.get(key)?.policy ?? null;
      if (policy) found.set(key, policy);
      if (keep) this.hold(key, { policy, until: now + POLICY_CACHE_TTL_MS });
    }
    return found;
  }

  /** After the change commits, every pod drops what it holds for these owners. */
  async changed(owners: readonly string[]): Promise<void> {
    await this.events.signal(
      owners.map((owner) => ({ type: POLICIES_CHANGED, tenantId: isTenant(owner) ? owner : PLATFORM_OWNER, key: owner, payload: {} })),
    );
  }

  private hold(key: string, entry: Held): void {
    this.held.delete(key);
    if (this.held.size >= MAX_KEYS) this.held.delete(this.held.keys().next().value as string);
    this.held.set(key, entry);
  }

  private forget(owner: string): void {
    this.generation += 1;
    if (!isTenant(owner)) {
      this.held.clear();
      return;
    }
    for (const key of this.held.keys()) if (ownerOf(key) === owner) this.held.delete(key);
  }
}

function isTenant(owner: string): boolean {
  return owner !== PLATFORM_OWNER && owner !== DEFAULTS_OWNER;
}

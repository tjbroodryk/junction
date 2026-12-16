import type { KeyMode } from '@junction/shared/v1';
import type { TenantId } from '../../kernel/index.js';

/**
 * Who is calling, resolved once by the guard and passed explicitly from there
 * on.
 *
 * **Tenant is an explicit parameter on every repository method — never
 * ambient.** This is the single most important structural rule in the service,
 * and the reason is not taste:
 *
 * most work runs outside the request that asked for it. A run is advanced by
 * whoever delivers its wake — the local timer, a RabbitMQ consumer, a
 * push to `/internal/wake` — and tool calls are resolved by workers. None of
 * those has the tenant's HTTP request, so a `@Injectable({ scope:
 * Scope.REQUEST })` tenant provider would have nothing to resolve from, and
 * would silently get whatever placeholder the container was holding.
 *
 * Threading it by hand is therefore not a stylistic preference over
 * `AsyncLocalStorage`; it is the only option that is the same on both paths.
 * Guard → controller → command → repository, explicitly, every time. There
 * is no row-level security behind it: a query that forgets its `tenant_id`
 * filter reads across tenants, so every repository method takes one.
 */
export interface TenantContext {
  kind: 'tenant';
  /** As the request named it in `Junction-Tenant`. */
  tenantId: TenantId;
  /** Its own, or this install's default. */
  keyMode: KeyMode;
  /** The deployment config's `tenants:` lists it, and owns its settings. */
  managed: boolean;
}

/**
 * The service key with no tenant named: the install's own view, across
 * tenants.
 *
 * Its own thing rather than a tenant with more rights, so that a repository
 * method taking a `TenantId` cannot be handed it by accident and quietly read
 * across every tenant in the database.
 */
export interface DeploymentContext {
  kind: 'deployment';
}

export type Caller = TenantContext | DeploymentContext;

/** Who answered an interrupt, on its audit line, when the caller does not say: every caller holds the one key. */
export const SERVICE_ACTOR = 'service';

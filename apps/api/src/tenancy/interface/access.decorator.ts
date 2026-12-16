import { SetMetadata } from '@nestjs/common';

/**
 * Who a route is for. Every route but `public` needs the service key.
 *
 * - `public`: anyone, no key: health.
 * - `deployment`: the install as a whole, across tenants, and no
 *   `Junction-Tenant`: listing tenants, setting one's policies.
 * - `tenant`: one tenant, named by `Junction-Tenant`: runs, conversations,
 *   credentials.
 * - `either`: one tenant if the request names one, every tenant if not: a
 *   worker leasing tool calls.
 */
export type Access = 'public' | 'deployment' | 'tenant' | 'either';

export const ACCESS_METADATA = 'junction:access';

/**
 * Mandatory on every route: `AccessGuard` refuses one without it, so a new
 * endpoint cannot ship open, or for the wrong caller, by being forgotten.
 */
export const RequireAccess = (access: Access): MethodDecorator & ClassDecorator => SetMetadata(ACCESS_METADATA, access);

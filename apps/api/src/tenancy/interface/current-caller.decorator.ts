import { createParamDecorator, type ExecutionContext } from '@nestjs/common';
import { AuthenticationFailed, InvariantViolation } from '../../kernel/index.js';
import type { Caller, TenantContext } from '../domain/caller.js';
import type { CallerRequest } from './access.guard.js';

/** The caller, whoever they are: for an `either` route, which serves one tenant or all of them. */
export const CurrentCaller = createParamDecorator((_data: unknown, context: ExecutionContext): Caller => resolve(context));

/**
 * The tenant the request named, on a `tenant` route.
 *
 * From here the tenant is threaded by hand into every command and every
 * repository call. See `caller.ts` for why it is a parameter rather than
 * something ambient, which is a structural constraint rather than a
 * preference.
 */
export const CurrentTenant = createParamDecorator((_data: unknown, context: ExecutionContext): TenantContext => {
  const caller = resolve(context);
  // The guard names a tenant for every `tenant` route; reaching here without
  // one is a route declaring the wrong access.
  if (caller.kind !== 'tenant') throw new InvariantViolation('This route acts for one tenant: name it in `Junction-Tenant`.');
  return caller;
});

function resolve(context: ExecutionContext): Caller {
  const { caller } = context.switchToHttp().getRequest<CallerRequest>();
  // No caller means a route ran without the guard: a wiring mistake, and a 401 either way.
  if (!caller) throw new AuthenticationFailed('Not authenticated. Send `Authorization: Bearer …`.');
  return caller;
}

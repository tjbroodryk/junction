import { createHash, timingSafeEqual } from 'node:crypto';
import { Inject, Injectable, type CanActivate, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { TENANT_HEADER, type KeyMode } from '@junction/shared/v1';
import type { Request } from 'express';
import { JUNCTION_CONFIG, type JunctionConfig } from '../../config.js';
import { DEPLOYMENT_CONFIG } from '../../deployment/application/load.js';
import { defaultKeyMode, type DeploymentConfig } from '../../deployment/domain/config.js';
import { ActionNotPermitted, AuthenticationFailed, InvariantViolation, TenantId } from '../../kernel/index.js';
import { TenantDirectory } from '../application/tenant-directory.js';
import type { Caller } from '../domain/caller.js';
import { ACCESS_METADATA, type Access } from './access.decorator.js';

/** The request, once the guard has established who is calling. */
export interface CallerRequest extends Request {
  caller?: Caller;
}

/**
 * Establishes who is calling: the service key, then the tenant the request
 * names in `Junction-Tenant`.
 *
 * The key is configuration, `JUNCTION_API_KEY` and during a rotation
 * `JUNCTION_API_KEY_NEXT`, compared as digests in constant time with no
 * database read, so a service hammered with garbage tokens issues no query
 * for them. Whoever holds it acts for any tenant; which one a request is for
 * is the caller's to say, and from there junction keeps it to that tenant.
 *
 * **Fails closed.** A route with no `@RequireAccess` is refused rather than
 * served, so a new endpoint cannot ship open, or taking a tenant it never
 * reads, by being forgotten.
 */
@Injectable()
export class AccessGuard implements CanActivate {
  private readonly digests: readonly Buffer[];

  constructor(
    private readonly reflector: Reflector,
    private readonly tenants: TenantDirectory,
    @Inject(JUNCTION_CONFIG) config: JunctionConfig,
    @Inject(DEPLOYMENT_CONFIG) private readonly deployment: DeploymentConfig | null,
  ) {
    const { current, next } = config.serviceKeys;
    this.digests = [current, ...(next ? [next] : [])].map(digestOf);
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const access = this.reflector.getAllAndOverride<Access>(ACCESS_METADATA, [context.getHandler(), context.getClass()]);
    if (access === undefined) {
      // A wiring mistake rather than a caller's, and refused anyway. The
      // message says which route so it is one grep to fix.
      throw new ActionNotPermitted(`${context.getClass().name}.${context.getHandler().name} declares no access, so it is refused. Add @RequireAccess(...).`);
    }
    if (access === 'public') return true;

    const request = context.switchToHttp().getRequest<CallerRequest>();
    const presented = bearer(request);
    if (!presented) throw new AuthenticationFailed('Send the service key as `Authorization: Bearer …`.');
    if (!this.isServiceKey(presented)) throw new AuthenticationFailed('That key is not valid.');

    const named = tenantHeader(request);
    switch (access) {
      case 'deployment':
        if (named !== null) throw new InvariantViolation(`This route is about the whole install, not one tenant: send it without \`${TENANT_HEADER}\`.`);
        request.caller = { kind: 'deployment' };
        return true;
      case 'either':
        request.caller = named === null ? { kind: 'deployment' } : await this.tenant(named);
        return true;
      case 'tenant':
        if (named === null) throw new InvariantViolation(`Name the tenant this request is for: \`${TENANT_HEADER}: <tenant>\`.`);
        request.caller = await this.tenant(named);
        return true;
    }
  }

  private async tenant(named: string): Promise<Caller> {
    const tenantId = TenantId.from(named);
    const row = await this.tenants.resolve(tenantId);
    if (row.disabledAt) throw new ActionNotPermitted(`Tenant "${named}" is disabled.`);
    return { kind: 'tenant', tenantId, keyMode: (row.keyMode as KeyMode | null) ?? defaultKeyMode(this.deployment), managed: row.managed };
  }

  private isServiceKey(presented: string): boolean {
    const digest = digestOf(presented);
    // Every key compared, so the time taken does not say which one matched.
    return this.digests.map((known) => timingSafeEqual(known, digest)).includes(true);
  }
}

function digestOf(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

function bearer(request: Request): string | null {
  const header = request.headers.authorization;
  if (!header) return null;
  const [scheme, ...rest] = header.split(' ');
  if (scheme?.toLowerCase() !== 'bearer') return null;
  const value = rest.join(' ').trim();
  return value.length > 0 ? value : null;
}

function tenantHeader(request: Request): string | null {
  const value = request.headers[TENANT_HEADER];
  if (Array.isArray(value)) throw new InvariantViolation(`Send \`${TENANT_HEADER}\` once.`);
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

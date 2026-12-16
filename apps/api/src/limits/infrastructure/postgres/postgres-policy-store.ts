import { Inject, Injectable } from '@nestjs/common';
import { and, eq, notInArray, sql } from 'drizzle-orm';
import { UNIT_OF_WORK, type UnitOfWork } from '../../../database/unit-of-work.js';
import { PolicyId } from '../../../kernel/index.js';
import type { PolicyStore } from '../../application/policy-store.js';
import type { GoverningPolicy, PolicySpec, StoredPolicy } from '../../domain/policy.js';
import { DEFAULTS_OWNER, PLATFORM_OWNER, ownerOf } from '../../domain/resource-key.js';
import { policiesStatement, policyOf, type PolicyRow } from './rate-limit-store.sql.js';
import { rateLimitPolicy, type RateLimitPolicyRow } from './schema.js';

@Injectable()
export class PostgresPolicyStore implements PolicyStore {
  constructor(@Inject(UNIT_OF_WORK) private readonly uow: UnitOfWork) {}

  async put(spec: PolicySpec): Promise<StoredPolicy> {
    const returnsOnRelease = spec.returnsOnRelease ?? false;
    const horizonMs = spec.horizonMs ?? null;
    const [row] = await this.uow.queryable
      .insert(rateLimitPolicy)
      .values({
        id: PolicyId.create().value,
        tenantId: tenantOf(spec.pattern),
        pattern: spec.pattern,
        capacity: String(spec.capacity),
        refillAmount: String(spec.refillAmount),
        refillPeriodMs: spec.refillPeriodMs,
        returnsOnRelease,
        horizonMs,
      })
      .onConflictDoUpdate({
        target: [rateLimitPolicy.pattern],
        set: {
          capacity: String(spec.capacity),
          refillAmount: String(spec.refillAmount),
          refillPeriodMs: spec.refillPeriodMs,
          returnsOnRelease,
          horizonMs,
          updatedAt: sql`now()`,
        },
      })
      .returning();
    return toStored(row as RateLimitPolicyRow);
  }

  async list(owner: string): Promise<StoredPolicy[]> {
    const rows = await this.uow.queryable.select().from(rateLimitPolicy).where(eq(rateLimitPolicy.owner, owner)).orderBy(rateLimitPolicy.pattern);
    return rows.map(toStored);
  }

  async byId(id: string): Promise<StoredPolicy | null> {
    const [row] = await this.uow.queryable.select().from(rateLimitPolicy).where(eq(rateLimitPolicy.id, id)).limit(1);
    return row ? toStored(row) : null;
  }

  async remove(tenantId: string, pattern: string): Promise<boolean> {
    const rows = await this.uow.queryable
      .delete(rateLimitPolicy)
      .where(and(eq(rateLimitPolicy.tenantId, tenantId), eq(rateLimitPolicy.pattern, pattern)))
      .returning({ id: rateLimitPolicy.id });
    return rows.length > 0;
  }

  async replace(owner: string, specs: readonly PolicySpec[]): Promise<void> {
    const patterns = specs.map((spec) => spec.pattern);
    await this.uow.queryable
      .delete(rateLimitPolicy)
      .where(and(eq(rateLimitPolicy.owner, owner), patterns.length > 0 ? notInArray(rateLimitPolicy.pattern, patterns) : sql`true`));
    for (const spec of specs) await this.put(spec);
  }

  /** By the take's own SQL (`governingPolicy`), so this and the enforcement cannot disagree. */
  async governing(keys: readonly string[]): Promise<Map<string, GoverningPolicy>> {
    if (keys.length === 0) return new Map();
    const rows = await this.uow.queryable.execute<PolicyRow>(policiesStatement(keys));
    return new Map(rows.rows.map((row) => [row.resource_key, { policyId: row.id, policy: policyOf(row) }]));
  }
}

/** The tenant a pattern's owner names, or null for `platform` and this install's defaults: the column the cascade reads. */
function tenantOf(pattern: string): string | null {
  const owner = ownerOf(pattern);
  return owner === PLATFORM_OWNER || owner === DEFAULTS_OWNER ? null : owner;
}

function toStored(row: RateLimitPolicyRow): StoredPolicy {
  return {
    id: row.id,
    pattern: row.pattern,
    owner: row.owner ?? ownerOf(row.pattern),
    capacity: Number(row.capacity),
    refillAmount: Number(row.refillAmount),
    refillPeriodMs: row.refillPeriodMs,
    returnsOnRelease: row.returnsOnRelease,
    horizonMs: row.horizonMs,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

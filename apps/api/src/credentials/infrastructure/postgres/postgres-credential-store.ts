import { Inject, Injectable } from '@nestjs/common';
import type { BedrockAuth, Provider } from '@junction/shared/v1';
import { and, eq, isNull, or, sql } from 'drizzle-orm';
import { UNIT_OF_WORK, type UnitOfWork } from '../../../database/unit-of-work.js';
import type { CredentialStore } from '../../application/credential-store.js';
import type { CredentialFields, KeySource, StoredCredential } from '../../domain/credential.js';
import { providerCredential, type ProviderCredentialRow } from './schema.js';

@Injectable()
export class PostgresCredentialStore implements CredentialStore {
  constructor(@Inject(UNIT_OF_WORK) private readonly uow: UnitOfWork) {}

  async upsert(owner: string | null, name: string, fields: CredentialFields): Promise<StoredCredential> {
    const set = { ...fields, lastError: null, disabledAt: null };
    const [row] = await this.uow.queryable
      .insert(providerCredential)
      .values({ id: `cred_${crypto.randomUUID().replaceAll('-', '')}`, tenantId: owner, name, ...set })
      .onConflictDoUpdate(
        owner
          ? { target: [providerCredential.tenantId, providerCredential.name], targetWhere: sql`${providerCredential.tenantId} IS NOT NULL`, set: { ...set, rotatedAt: new Date() } }
          : { target: [providerCredential.name], targetWhere: sql`${providerCredential.tenantId} IS NULL`, set: { ...set, rotatedAt: new Date() } },
      )
      .returning();
    return toStored(row as ProviderCredentialRow);
  }

  async list(owner: string | null): Promise<StoredCredential[]> {
    const rows = await this.uow.queryable.select().from(providerCredential).where(ownedBy(owner)).orderBy(providerCredential.name);
    return rows.map(toStored);
  }

  async remove(owner: string | null, name: string): Promise<StoredCredential | null> {
    const [row] = await this.uow.queryable
      .delete(providerCredential)
      .where(and(ownedBy(owner), eq(providerCredential.name, name)))
      .returning();
    return row ? toStored(row) : null;
  }

  async candidates(tenantId: string, name: string): Promise<StoredCredential[]> {
    const rows = await this.uow.queryable
      .select()
      .from(providerCredential)
      .where(and(eq(providerCredential.name, name), isNull(providerCredential.disabledAt), or(eq(providerCredential.tenantId, tenantId), isNull(providerCredential.tenantId))));
    return rows.map(toStored);
  }
}

function ownedBy(owner: string | null) {
  return owner ? eq(providerCredential.tenantId, owner) : isNull(providerCredential.tenantId);
}

function toStored(row: ProviderCredentialRow): StoredCredential {
  return {
    id: row.id,
    tenantId: row.tenantId,
    name: row.name,
    provider: row.provider as Provider,
    source: row.source as KeySource,
    sourceName: row.sourceName,
    secretVault: row.secretVault,
    secretName: row.secretName,
    secretVaultId: row.secretVaultId,
    baseUrl: row.baseUrl,
    azureResource: row.azureResource,
    apiVersion: row.apiVersion,
    headers: (row.headers as Record<string, string> | null) ?? {},
    aws: (row.aws as BedrockAuth | null) ?? null,
    verifiedAt: row.verifiedAt,
    lastError: row.lastError,
    rotatedAt: row.rotatedAt,
    disabledAt: row.disabledAt,
    createdAt: row.createdAt,
  };
}

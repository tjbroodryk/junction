import { sql } from 'drizzle-orm';
import { check, jsonb, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';
import { tenant } from '../../../tenancy/infrastructure/postgres/schema.js';

/**
 * The Postgres vault: one encrypted secret per key. Nothing here opens
 * without the master key (`local`) or KMS (`kms`), and each row is sealed
 * with its own key as authenticated data, so a payload moved onto another
 * row fails to open.
 */
export const secret = pgTable('secret', {
  key: text('key').primaryKey(),
  cipher: text('cipher').notNull(),
  keyId: text('key_id').notNull(),
  /** Base64. The KMS-wrapped data key; null for `local`. */
  wrappedKey: text('wrapped_key'),
  /** Base64: iv ‖ ciphertext ‖ tag. */
  payload: text('payload').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .notNull()
    .default(sql`now()`),
});

/**
 * A credential — everything about it except the secret. A tenant's own, or,
 * with no tenant, the platform's. Named, so one owner can hold several for a
 * provider and a model can say which it uses.
 *
 * The three `secret_*` columns are a `SecretRef`: which vault holds it, the
 * logical name, and whatever id the vault handed back. **No column here can be
 * used to call a provider.** A dump of this database is a list of the fact
 * that keys exist, which is exactly what it should be.
 *
 * `verified_at` and `last_error` are for proving a key against the provider,
 * which nothing does yet: a bad key shows up as a failed model call.
 */
export const providerCredential = pgTable(
  'provider_credential',
  {
    id: text('id').primaryKey(),
    /** Null for a platform credential. */
    tenantId: text('tenant_id').references(() => tenant.id, { onDelete: 'cascade' }),
    /** Unique per owner. Defaults to the provider, which is the one a model gets when it names none. */
    name: text('name').notNull(),
    provider: text('provider').notNull(),

    /**
     * Where the key comes from at call time: `vault`, the `secret_*` columns
     * (or none, for a Bedrock role); `callback`, the credential lookup
     * `source_name` names, asked each time and never stored. `CredentialSource`.
     */
    source: text('source').notNull().default('vault'),
    sourceName: text('source_name'),
    /** Null for a credential with no secret: a Bedrock role to assume, the platform's own AWS identity, or a callback's. */
    secretVault: text('secret_vault'),
    secretName: text('secret_name'),
    secretVaultId: text('secret_vault_id'),

    /** Overrides the provider's default endpoint — a proxy, a private region. */
    baseUrl: text('base_url'),
    /** Azure only: the resource the deployment lives under. */
    azureResource: text('azure_resource'),
    apiVersion: text('api_version'),
    /** Extra headers sent on every call with this credential. */
    headers: jsonb('headers').notNull().default(sql`'{}'::jsonb`),
    /** Bedrock: region, and the role to assume or the access key id. */
    aws: jsonb('aws'),

    verifiedAt: timestamp('verified_at', { withTimezone: true }),
    /** What went wrong the last time it was used or verified. */
    lastError: text('last_error'),
    rotatedAt: timestamp('rotated_at', { withTimezone: true }),
    disabledAt: timestamp('disabled_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .default(sql`now()`),
  },
  (table) => [
    // Rotation replaces a row rather than appending, so there is never a
    // moment where two rows both claim one name.
    uniqueIndex('provider_credential_tenant_name').on(table.tenantId, table.name).where(sql`${table.tenantId} IS NOT NULL`),
    uniqueIndex('provider_credential_platform_name').on(table.name).where(sql`${table.tenantId} IS NULL`),
    // A callback credential names its lookup and holds no secret; a vault one has no lookup.
    check(
      'provider_credential_source',
      sql`(${table.source} = 'vault' AND ${table.sourceName} IS NULL) OR (${table.source} = 'callback' AND ${table.sourceName} IS NOT NULL AND ${table.secretName} IS NULL)`,
    ),
  ],
);

export type ProviderCredentialRow = typeof providerCredential.$inferSelect;

export const CREDENTIAL_SOURCES = ['vault', 'callback'] as const;
export type CredentialSource = (typeof CREDENTIAL_SOURCES)[number];

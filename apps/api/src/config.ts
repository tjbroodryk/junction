/**
 * What this install is, read once from the environment.
 *
 * One zod shape per subsystem (`env.ts` has the field kinds), parsed when
 * the application is built: the failures worth catching are "unset and it
 * matters" and "set to something that is not a number", and the parse
 * names every variable that failed in one go.
 *
 * The ports are the part to read first. junction serves two listeners and
 * they are deliberately separate — the product on `PORT` and the scrape
 * endpoint on `OTEL_EXPORTER_PROMETHEUS_PORT` — because the second must
 * never be reachable from the internet.
 */
import type { z } from 'zod';
import { chosen } from './backend.js';
import { type Env, commaList, oneOf, onOff, positive, readEnv, required, text } from './env.js';
import { type Leases, leasesFromEnv } from './leases.js';

export const SERVICE_NAME = '@junction/api';

/** The product surface. */
export const DEFAULT_HTTP_PORT = 3002;
/** The Prometheus scrape endpoint. */
export const DEFAULT_METRICS_PORT = 9465;

export interface JunctionConfig {
  port: number;
  /** `JUNCTION_CORS_ORIGIN`: comma-separated origins, or `*` when unset. */
  corsOrigin: string[] | true;
  /**
   * `JUNCTION_API_KEY`: the one key every request but health carries, held by
   * the services in front of junction. With it they act for any tenant, naming
   * it in `Junction-Tenant`; isolation between tenants is theirs to decide and
   * junction's to keep. `JUNCTION_API_KEY_NEXT` is accepted too, for a
   * rotation: roll it out, move the callers over, then make it the key.
   */
  serviceKeys: { current: string; next: string | null };
  /** The platform's credentials from the environment, spent only for tenants whose `keyMode` allows it. */
  envProviderKeys: EnvProviderKeys;
  database: DatabaseConfig;
  leases: Leases;
  /**
   * `JUNCTION_RATE_LIMIT_SYNC_COMMIT`, default `off`: whether a take, settle or refund
   * waits for its commit to reach disk. A key's lock is held until the commit,
   * so waiting for the flush is what limits how many calls a hot key admits a
   * second. Off, a crash of Postgres can lose the last moments of takes and
   * settles, so a key may admit a little over its limit just after one.
   */
  rateLimitSyncCommit: boolean;
  vault: VaultConfig;
  /**
   * `JUNCTION_DEPLOYMENT_CONFIG`: this install's platform configuration
   * (models, aliases, credentials, policies, plugins) and, when it has a
   * `tenants:` section, its tenants too, whose API writes are then refused.
   * See `docs/deployment.md`.
   */
  deploymentConfig: string | null;
}

/** The one database everything but the transports lives in, in every mode. */
export interface DatabaseConfig {
  /** `DATABASE_URL`. Required: the service cannot start without it. */
  url: string;
  /**
   * `DATABASE_POOL_MAX`, default 10: connections per pod. Postgres' limit is
   * a cluster-wide budget, and this multiplies by replica count.
   */
  poolMax: number;
  /**
   * `DATABASE_SYNCHRONOUS_COMMIT`, default `off`: a commit returns before
   * its WAL record is flushed, so a write the database had acknowledged can
   * be lost if the database itself crashes in the next fraction of a second
   * (three `wal_writer_delay`s at most). Nothing is corrupted or
   * half-applied — a lost write is lost whole — and runs are repaired from
   * their rows by the sweeper, which is what makes the trade worth it: the
   * flush was the largest single wait on every write.
   *
   * With `pooler: 'transaction'` it is not sent: it is what the role's
   * default is expected to be, and the boot checks it is.
   */
  synchronousCommit: 'on' | 'off';
  /** `DATABASE_POOLER`, or what `JUNCTION_BACKEND` gives it. See `BackendSettings.DATABASE_POOLER`. */
  pooler: 'none' | 'transaction';
}

/**
 * Where tenant secrets are kept, chosen at deploy time (`JUNCTION_VAULT`).
 * `postgres` seals them under a local master key, `kms` under AWS KMS; both
 * store the sealed rows in Postgres. `memory` forgets them on restart and is
 * refused in production.
 */
export interface VaultConfig {
  kind: 'memory' | 'postgres' | 'kms';
  /** `JUNCTION_VAULT_KEY`: 32 bytes, base64. Required for `postgres`; with `kms`, kept to read rows sealed before the move. */
  localKey: string | null;
  /** `JUNCTION_VAULT_KEY_PREVIOUS`: older local keys, comma separated, for reading only. */
  previousLocalKeys: string[];
  /** `JUNCTION_KMS_KEY_ID`: a key id, ARN or alias. Required for `kms`. */
  kmsKeyId: string | null;
}

/** The platform's credentials as environment variables: the fallback when the deployment config names none. */
export interface EnvProviderKeys {
  anthropic: string | null;
  openai: string | null;
  google: string | null;
  azure: { apiKey: string; resource: string; apiVersion: string } | null;
  openaiCompatible: { apiKey: string; baseUrl: string } | null;
  typesafe: string | null;
  /** `BEDROCK_REGION`. Bedrock as the service's own AWS identity (its role, or the usual AWS env); there is no key. */
  bedrock: { region: string } | null;
}

const providerKeysShape = {
  ANTHROPIC_API_KEY: text(),
  OPENAI_API_KEY: text(),
  GOOGLE_GENERATIVE_AI_API_KEY: text(),
  AZURE_API_KEY: text(),
  AZURE_RESOURCE_NAME: text(),
  AZURE_API_VERSION: text(),
  OPENAI_COMPATIBLE_API_KEY: text(),
  OPENAI_COMPATIBLE_BASE_URL: text(),
  TYPESAFE_API_KEY: text(),
  BEDROCK_REGION: text(),
};

const shape = {
  PORT: positive(DEFAULT_HTTP_PORT),
  JUNCTION_CORS_ORIGIN: commaList(),
  JUNCTION_API_KEY: required('is not set: the key callers send as `Authorization: Bearer …`; `openssl rand -hex 32`'),
  JUNCTION_API_KEY_NEXT: text(),
  DATABASE_URL: required('is not set; the API cannot start without its database'),
  DATABASE_POOL_MAX: positive(10),
  DATABASE_SYNCHRONOUS_COMMIT: onOff(false),
  JUNCTION_RATE_LIMIT_SYNC_COMMIT: onOff(false),
  JUNCTION_VAULT: oneOf(['memory', 'postgres', 'kms'], 'memory'),
  JUNCTION_VAULT_KEY: text(),
  JUNCTION_VAULT_KEY_PREVIOUS: commaList(),
  JUNCTION_KMS_KEY_ID: text(),
  JUNCTION_DEPLOYMENT_CONFIG: text(),
  NODE_ENV: text(),
  ...providerKeysShape,
};

export function junctionConfigFromEnv(env: Env = process.env): JunctionConfig {
  const read = readEnv(shape, env);
  return {
    port: read.PORT,
    corsOrigin: read.JUNCTION_CORS_ORIGIN.length > 0 ? read.JUNCTION_CORS_ORIGIN : true,
    serviceKeys: serviceKeys(read),
    envProviderKeys: envProviderKeys(read),
    database: {
      url: read.DATABASE_URL,
      poolMax: read.DATABASE_POOL_MAX,
      synchronousCommit: read.DATABASE_SYNCHRONOUS_COMMIT ? 'on' : 'off',
      pooler: databasePooler(env),
    },
    leases: leasesFromEnv(env),
    rateLimitSyncCommit: read.JUNCTION_RATE_LIMIT_SYNC_COMMIT,
    vault: vault(read),
    deploymentConfig: read.JUNCTION_DEPLOYMENT_CONFIG ?? null,
  };
}

type Read = z.output<z.ZodObject<typeof shape>>;

export function databasePooler(env: Env): DatabaseConfig['pooler'] {
  const { value, by } = chosen(env, 'DATABASE_POOLER');
  switch (value) {
    case 'none':
    case 'transaction':
      return value;
    default:
      throw new Error(`DATABASE_POOLER must be none or transaction, not "${value}" (${by})`);
  }
}

function vault(read: Read): VaultConfig {
  const kind = read.JUNCTION_VAULT;
  const config: VaultConfig = {
    kind,
    localKey: read.JUNCTION_VAULT_KEY ?? null,
    previousLocalKeys: read.JUNCTION_VAULT_KEY_PREVIOUS,
    kmsKeyId: read.JUNCTION_KMS_KEY_ID ?? null,
  };
  if (kind === 'postgres' && !config.localKey) throw new Error('JUNCTION_VAULT=postgres needs JUNCTION_VAULT_KEY: `openssl rand -base64 32`.');
  if (kind === 'kms' && !config.kmsKeyId) throw new Error('JUNCTION_VAULT=kms needs JUNCTION_KMS_KEY_ID.');
  if (kind === 'memory' && read.NODE_ENV === 'production') {
    throw new Error('JUNCTION_VAULT is unset or memory in production, which would lose every tenant key on restart. Set it to postgres or kms.');
  }
  return config;
}

/**
 * The platform's credentials here are configuration, not vault entries.
 *
 * A vault buys nothing when the process needs a credential to read the vault
 * anyway — the trust root is the environment either way. Tenant credentials
 * are a different matter entirely: they are somebody else's money, and a dump
 * of our database must not contain any, which is exactly what `SecretRef` is for.
 */
export function envProviderKeysFromEnv(env: Env = process.env): EnvProviderKeys {
  return envProviderKeys(readEnv(providerKeysShape, env));
}

function envProviderKeys(read: z.output<z.ZodObject<typeof providerKeysShape>>): EnvProviderKeys {
  return {
    anthropic: read.ANTHROPIC_API_KEY ?? null,
    openai: read.OPENAI_API_KEY ?? null,
    google: read.GOOGLE_GENERATIVE_AI_API_KEY ?? null,
    // Both halves or neither: an Azure key with no resource names no endpoint,
    // and a resource with no key cannot be called. A half-configured provider
    // that looks configured fails at the first step rather than at boot.
    azure:
      read.AZURE_API_KEY && read.AZURE_RESOURCE_NAME
        ? {
            apiKey: read.AZURE_API_KEY,
            resource: read.AZURE_RESOURCE_NAME,
            apiVersion: read.AZURE_API_VERSION ?? '2024-10-01-preview',
          }
        : null,
    openaiCompatible:
      read.OPENAI_COMPATIBLE_API_KEY && read.OPENAI_COMPATIBLE_BASE_URL
        ? { apiKey: read.OPENAI_COMPATIBLE_API_KEY, baseUrl: read.OPENAI_COMPATIBLE_BASE_URL.replace(/\/+$/, '') }
        : null,
    typesafe: read.TYPESAFE_API_KEY ?? null,
    bedrock: read.BEDROCK_REGION ? { region: read.BEDROCK_REGION } : null,
  };
}

/** Short keys are refused: anyone who reaches the service and guesses one acts for every tenant. */
const MIN_SERVICE_KEY_LENGTH = 32;

// No generated default: a service that minted its own key at boot would print
// a secret to the log and change it on every restart.
function serviceKeys(read: Read): JunctionConfig['serviceKeys'] {
  const current = read.JUNCTION_API_KEY;
  const next = read.JUNCTION_API_KEY_NEXT ?? null;
  for (const [name, key] of [['JUNCTION_API_KEY', current], ['JUNCTION_API_KEY_NEXT', next]] as const) {
    if (key !== null && key.length < MIN_SERVICE_KEY_LENGTH) throw new Error(`${name} is shorter than ${MIN_SERVICE_KEY_LENGTH} characters: \`openssl rand -hex 32\`.`);
  }
  return { current, next };
}

/** What the container injects to reach the parsed configuration. */
export const JUNCTION_CONFIG = Symbol('JunctionConfig');

import { KEY_MODES, PROVIDERS, type CompactionPolicy, type KeyMode, type PluginSpec, type Provider, type PutDeploymentBody, type PutCredentialBody } from '@junction/shared/v1';
import { credentialProblems } from '../../credentials/domain/credential-problems.js';
import { compactionProblems } from '../../harness/domain/compaction.js';
import { queueNameProblem } from '../../harness/domain/tool-queue.js';
import { ActionNotPermitted, tenantIdProblem } from '../../kernel/index.js';
import type { PolicySpec } from '../../limits/domain/policy.js';
import { namesAnOwner } from '../../limits/domain/resource-key.js';
import { deploymentProblems } from '../../models/domain/deployments.js';
import { SUPPORTED_MODELS } from '../../models/domain/supported-models.js';
import { callbackUrlProblem, parsePlugins, signingSecretProblem } from '../../plugins/domain/specs.js';

/**
 * An install's configuration rather than its traffic: the platform's
 * policies, credentials and models, its plugins, and the settings of the
 * tenants it lists (rate-limit policies, credentials, compaction policies).
 * A tenant it lists is managed: its settings change here and nowhere else.
 * Every other tenant is the API's, created by the first request that names it.
 *
 * Policies come in three layers: `platform.policies` (the platform layer),
 * `platform.defaultPolicies` (the defaults layer) and each tenant's own
 * `policies` (the tenant layer), as `PolicyLayer` names them on the wire.
 */
export interface DeploymentConfig {
  version: 1;
  platform: {
    /** The key mode of a tenant that has none of its own. Left out: `byok_preferred`. */
    keyMode: KeyMode;
    /** On `platform::` keys: capacity every tenant draws on together, such as the platform credential's provider limits. */
    policies: PolicySpec[];
    /**
     * Every tenant's limits, each on its own buckets, until a policy written
     * for that tenant (here under `tenants`, or by the operator over the API)
     * matches as specifically. Null (left out): the built-in defaults.
     */
    defaultPolicies: PolicySpec[] | null;
    /** Every tenant's tool queues of these names, each tenant's counted on its own. A tenant's own `queues` win. */
    queues: QueueEntry[];
    /** Credentials the platform's own models call with, by name. */
    credentials: Record<string, PutCredentialBody>;
    /** Endpoints a credential's key can be fetched from at call time (`from`), by name. */
    credentialLookups: Record<string, CredentialLookupConfig>;
    /** The supported models this install offers, by id. Null (left out): all of them. */
    offeredModels: string[] | null;
    /** The platform's model deployments of supported models under names of its own, for every tenant. */
    deployments: Record<string, PutDeploymentBody>;
    /** Old model ids pointed at the model that replaces them: `{ claude-sonnet-5: claude-sonnet-5-5 }`. */
    aliases: Record<string, string>;
  };
  /** The tenants whose settings this file owns. The rest are configured over the API. */
  tenants: TenantEntry[];
  /** This install's plugins, by name; a run opts into them with `plugins`. */
  plugins: Record<string, PluginSpec>;
  /** A context plugin's signing secret, by plugin name: kept out of the spec a run carries. */
  pluginSecrets: Record<string, string>;
}

/**
 * Where a credential `from` it gets its key: junction POSTs a signed
 * `CredentialLookupRequest` to `url` when a call needs the key, and holds
 * the answer in memory only, for its `ttlSec` up to `cacheTtlSec`. See
 * `docs/credential-callback.md`.
 */
export interface CredentialLookupConfig {
  kind: 'callback';
  url: string;
  /** Signs each request; a reference (`${aws-sm:…}`), resolved at load. */
  secret: string;
  /** Default 2000. */
  timeoutMs: number;
  /** The most an answer may be kept for. Default 300; 0 keeps none. */
  cacheTtlSec: number;
}

export interface TenantEntry {
  /** The tenant, as requests name it in `Junction-Tenant`. */
  id: string;
  /** Null (left out): `platform.keyMode`. */
  keyMode: KeyMode | null;
  /** Its requests are refused. */
  disabled: boolean;
  /** This tenant's own, over `platform.defaultPolicies`. */
  policies: PolicySpec[];
  /** This tenant's tool queues, over `platform.queues`. */
  queues: QueueEntry[];
  /** By name: the provider for the default one, any name with `provider` for more. */
  credentials: Record<string, PutCredentialBody>;
  /** The tenant's own model deployments of supported models: its Azure deployments, pinned versions. */
  deployments: Record<string, PutDeploymentBody>;
  compactionPolicies: Record<string, CompactionPolicy>;
}

/**
 * A tool queue's limits, by its name: `queues: { billing: { maxConcurrency: 32 } }`.
 * `maxConcurrency` is the most calls offered to its workers and not yet
 * resolved at once; calls past it wait their turn in the fair queue. Left
 * out, the queue is unbounded.
 */
export interface QueueEntry {
  name: string;
  maxConcurrency: number | null;
}

/**
 * A queue's limits as the policies the limiter enforces, without the owner
 * they sit under: `maxConcurrency` is a concurrency policy on the queue's
 * in-flight key (`queueKey`). An unbounded queue has none.
 */
export function queuePolicies(queues: readonly QueueEntry[]): PolicySpec[] {
  return queues.flatMap((queue) =>
    queue.maxConcurrency === null
      ? []
      : [{ pattern: `tool-queue::${queue.name}::in-flight`, capacity: queue.maxConcurrency, refillAmount: 0, refillPeriodMs: 1_000, returnsOnRelease: true, horizonMs: null }],
  );
}

/** Refuses an API write to the settings of a tenant the deployment config lists. */
export function refuseWhenManaged(tenant: { managed: boolean }, what: string): void {
  if (tenant.managed) {
    throw new ActionNotPermitted(`This tenant's ${what} are managed by this install's deployment config (its \`tenants:\`), not the API. Change them there and redeploy.`);
  }
}

/** The key mode a tenant without its own has. */
export function defaultKeyMode(config: DeploymentConfig | null): KeyMode {
  return config?.platform.keyMode ?? 'byok_preferred';
}

export interface DeploymentConfigProblem {
  path: string;
  message: string;
}

/**
 * The config, with defaults filled in, or every problem with it as a path
 * and a message. With `unresolved`, a plugin secret that is still a `${…}`
 * reference is taken on trust, for checking a config whose secrets are not
 * reachable from where it is checked.
 */
export function parseDeploymentConfig(
  raw: unknown,
  options: { unresolved?: boolean } = {},
): { config: DeploymentConfig; problems: [] } | { config: null; problems: DeploymentConfigProblem[] } {
  const problems: DeploymentConfigProblem[] = [];
  const problem = (path: string, message: string) => problems.push({ path, message });
  const root = record(raw);
  if (!root) return { config: null, problems: [{ path: '', message: 'the config is a mapping with `version`, and `platform`, `plugins` or `tenants`' }] };
  if (root.version !== 1) problem('/version', 'version is 1');

  const platform = record(root.platform ?? {});
  if (!platform) problem('/platform', 'platform is a mapping');
  const platformPolicies = policies(platform?.policies, '/platform/policies', problem);
  // Before any credential, so each `from` can be checked against them.
  const credentialLookups = lookups(platform?.credentialLookups, options, problem);
  const lookupNames = new Set(Object.keys(credentialLookups));

  const tenants: TenantEntry[] = [];
  const seenTenants = new Set<string>();
  const list = root.tenants ?? [];
  if (!Array.isArray(list)) problem('/tenants', 'tenants is a list');
  (Array.isArray(list) ? list : []).forEach((value, index) => {
    const at = `/tenants/${index}`;
    const entry = record(value);
    if (!entry) return problem(at, 'a tenant is a mapping');
    const id = typeof entry.id === 'string' ? entry.id : '';
    const idProblem = tenantIdProblem(id);
    if (idProblem) problem(`${at}/id`, idProblem);
    else if (seenTenants.has(id)) problem(`${at}/id`, `"${id}" is listed twice`);
    seenTenants.add(id);

    const keyMode = entry.keyMode === undefined ? null : (entry.keyMode as KeyMode);
    if (keyMode !== null && !(KEY_MODES as readonly string[]).includes(keyMode)) problem(`${at}/keyMode`, `keyMode is one of ${KEY_MODES.join(', ')}`);
    if (entry.disabled !== undefined && typeof entry.disabled !== 'boolean') problem(`${at}/disabled`, 'disabled is true or false');

    const compactionPolicies: Record<string, CompactionPolicy> = {};
    for (const [name, value] of Object.entries(record(entry.compactionPolicies ?? {}) ?? {})) {
      const found = compactionProblems(value);
      if (found.length > 0) problem(`${at}/compactionPolicies/${name}`, found.join('; '));
      else compactionPolicies[name] = value as CompactionPolicy;
    }

    tenants.push({
      id,
      keyMode,
      disabled: entry.disabled === true,
      policies: policies(entry.policies, `${at}/policies`, problem),
      queues: queues(entry.queues, `${at}/queues`, problem),
      credentials: credentials(entry.credentials, `${at}/credentials`, id, lookupNames, problem),
      deployments: deployments(entry.deployments, `${at}/deployments`, problem),
      compactionPolicies,
    });
  });

  const offeredModels = offeredModelsOf(platform?.offeredModels, problem);
  const offered = new Set(offeredModels ?? SUPPORTED_MODELS.map((model) => model.id));
  const platformDeployments = deployments(platform?.deployments, '/platform/deployments', problem);
  // A tenant may only deploy a model this install offers.
  (Array.isArray(root.tenants) ? tenants : []).forEach((entry, index) => {
    for (const [id, body] of Object.entries(entry.deployments)) {
      if (!offered.has(body.model)) problem(`/tenants/${index}/deployments/${id}/model`, `${body.model} is not one of platform.offeredModels`);
    }
  });
  const known = new Set([...offered, ...Object.keys(platformDeployments)]);
  const platformKeyMode = (platform?.keyMode ?? 'byok_preferred') as KeyMode;
  if (!(KEY_MODES as readonly string[]).includes(platformKeyMode)) problem('/platform/keyMode', `keyMode is one of ${KEY_MODES.join(', ')}`);
  const platformConfig = {
    keyMode: platformKeyMode,
    policies: platformPolicies,
    defaultPolicies: platform?.defaultPolicies === undefined ? null : policies(platform.defaultPolicies, '/platform/defaultPolicies', problem),
    queues: queues(platform?.queues, '/platform/queues', problem),
    credentials: credentials(platform?.credentials, '/platform/credentials', null, lookupNames, problem),
    credentialLookups,
    offeredModels,
    deployments: platformDeployments,
    aliases: aliases(platform?.aliases, platformDeployments, known, problem),
  };
  const plugins = parsePlugins(root.plugins, '/plugins', { unresolved: options.unresolved === true });
  problems.push(...plugins.problems);
  if (problems.length > 0) return { config: null, problems };
  return {
    config: { version: 1, platform: platformConfig, tenants, plugins: plugins.plugins, pluginSecrets: plugins.secrets },
    problems: [],
  };
}

/** The supported models offered, by id; every one must be supported. Null when left out: all of them. */
function offeredModelsOf(value: unknown, problem: (path: string, message: string) => void): string[] | null {
  if (value === undefined) return null;
  if (!Array.isArray(value) || value.some((id) => typeof id !== 'string')) {
    problem('/platform/offeredModels', 'the supported model ids this install offers');
    return null;
  }
  const supported = new Set(SUPPORTED_MODELS.map((model) => model.id));
  value.forEach((id: string, index) => {
    if (!supported.has(id)) problem(`/platform/offeredModels/${index}`, `"${id}" is not a supported model`);
  });
  return value as string[];
}

/**
 * Old model ids, each pointed at the model that replaces it. An alias may
 * point at another alias, and the end of each chain must be a model the
 * catalog holds: a supported model this install offers, or a platform
 * model deployment. A cycle, or an alias that is also a platform model
 * deployment, is refused.
 */
function aliases(
  value: unknown,
  declared: Record<string, PutDeploymentBody>,
  known: Set<string>,
  problem: (path: string, message: string) => void,
): Record<string, string> {
  const map = record(value ?? {});
  if (!map) {
    problem('/platform/aliases', 'aliases map an old model id to the id that replaces it');
    return {};
  }
  const out: Record<string, string> = {};
  for (const [from, to] of Object.entries(map)) {
    if (typeof to !== 'string' || to.trim() === '') problem(`/platform/aliases/${from}`, 'the model id it now means');
    else if (from in declared) problem(`/platform/aliases/${from}`, `"${from}" is also a platform model deployment; it cannot be both`);
    else out[from] = to;
  }
  for (const start of Object.keys(out)) {
    const seen = new Set<string>([start]);
    let at = out[start] as string;
    let circular = false;
    while (at in out) {
      if (seen.has(at)) {
        circular = true;
        break;
      }
      seen.add(at);
      at = out[at] as string;
    }
    if (circular) problem(`/platform/aliases/${start}`, `the aliases from "${start}" go round in a circle`);
    else if (!known.has(at)) problem(`/platform/aliases/${start}`, `"${at}" is neither a model this install offers nor a platform model deployment`);
  }
  return out;
}

/**
 * Credential lookups by name. A name is what a credential's `from` says; the
 * URL and secret are the deployment's alone, never a tenant's.
 */
function lookups(value: unknown, options: { unresolved?: boolean }, problem: (path: string, message: string) => void): Record<string, CredentialLookupConfig> {
  const out: Record<string, CredentialLookupConfig> = {};
  const map = record(value ?? {});
  if (!map) {
    problem('/platform/credentialLookups', 'credentialLookups map a name to `{ kind: callback, url, secret, timeoutMs?, cacheTtlSec? }`');
    return out;
  }
  for (const [name, item] of Object.entries(map)) {
    const here = `/platform/credentialLookups/${name}`;
    const entry = record(item);
    if (!entry) {
      problem(here, 'a credential lookup is `{ kind: callback, url, secret, timeoutMs?, cacheTtlSec? }`');
      continue;
    }
    let ok = true;
    const wrong = (path: string, message: string) => {
      ok = false;
      problem(path, message);
    };
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(name)) wrong(here, 'a lookup name is lower case letters, digits, ".", "_" and "-", up to 64');
    if (entry.kind !== 'callback') wrong(`${here}/kind`, 'kind is callback');
    const urlProblem = callbackUrlProblem(entry.url, 'the endpoint junction POSTs each credential request to', 'the answer is a key');
    if (urlProblem) wrong(`${here}/url`, urlProblem);
    const secretProblem = signingSecretProblem(entry.secret, options);
    if (secretProblem) wrong(`${here}/secret`, secretProblem);
    const timeoutMs = entry.timeoutMs ?? 2_000;
    if (typeof timeoutMs !== 'number' || !Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 30_000) {
      wrong(`${here}/timeoutMs`, 'a whole number of milliseconds from 100 to 30000');
    }
    const cacheTtlSec = entry.cacheTtlSec ?? 300;
    if (typeof cacheTtlSec !== 'number' || !Number.isInteger(cacheTtlSec) || cacheTtlSec < 0 || cacheTtlSec > 86_400) {
      wrong(`${here}/cacheTtlSec`, 'a whole number of seconds from 0 to 86400');
    }
    if (ok) {
      out[name] = { kind: 'callback', url: entry.url as string, secret: entry.secret as string, timeoutMs: timeoutMs as number, cacheTtlSec: cacheTtlSec as number };
    }
  }
  return out;
}

/** Credentials by name; the provider is the name unless `provider` says otherwise. */
function credentials(
  value: unknown,
  at: string,
  owner: string | null,
  lookupNames: ReadonlySet<string>,
  problem: (path: string, message: string) => void,
): Record<string, PutCredentialBody> {
  const out: Record<string, PutCredentialBody> = {};
  const map = record(value ?? {});
  if (!map) {
    problem(at, 'credentials map a name to `{ provider?, apiKey?, aws?, … }`');
    return out;
  }
  for (const [name, item] of Object.entries(map)) {
    const here = `${at}/${name}`;
    const credential = record(item);
    const provider = credential?.provider ?? name;
    if (!(PROVIDERS as readonly unknown[]).includes(provider) || provider === 'synthetic') {
      problem(here, `"${String(provider)}" is not a provider; name one with \`provider\``);
      continue;
    }
    const found = credentialProblems(owner, provider as Provider, credential as unknown as PutCredentialBody, lookupNames);
    if (found.length > 0) problem(here, found.join('; '));
    else out[name] = credential as unknown as PutCredentialBody;
  }
  return out;
}

/** Model deployments of supported models, by the name they are called under. */
function deployments(value: unknown, at: string, problem: (path: string, message: string) => void): Record<string, PutDeploymentBody> {
  const out: Record<string, PutDeploymentBody> = {};
  const map = record(value ?? {});
  if (!map) {
    problem(at, 'deployments map a name to `{ model, provider?, externalModelId?, credential? }`');
    return out;
  }
  for (const [id, item] of Object.entries(map)) {
    const found = deploymentProblems(id, item as PutDeploymentBody);
    if (found.length > 0) problem(`${at}/${id}`, found.join('; '));
    else out[id] = item as PutDeploymentBody;
  }
  return out;
}

function queues(value: unknown, at: string, problem: (path: string, message: string) => void): QueueEntry[] {
  if (value === undefined) return [];
  const map = record(value);
  if (!map) {
    problem(at, 'queues is a mapping of queue name to `{ maxConcurrency }`');
    return [];
  }
  return Object.entries(map).flatMap(([name, item]) => {
    const here = `${at}/${name}`;
    const named = queueNameProblem(name);
    if (named) problem(here, named);
    const entry = record(item ?? {});
    if (!entry) {
      problem(here, 'a queue is a mapping, `{ maxConcurrency }`');
      return [];
    }
    const max = entry.maxConcurrency;
    if (max !== undefined && max !== null && (typeof max !== 'number' || !Number.isInteger(max) || max < 1)) {
      problem(`${here}/maxConcurrency`, 'maxConcurrency is a whole number, 1 or more; leave it out for no bound');
    }
    return named ? [] : [{ name, maxConcurrency: typeof max === 'number' ? max : null }];
  });
}

function policies(value: unknown, at: string, problem: (path: string, message: string) => void): PolicySpec[] {
  return arrayAt(value, at, problem).flatMap((item, index) => {
    const entry = record(item);
    const here = `${at}/${index}`;
    if (!entry || typeof entry.pattern !== 'string' || entry.pattern.trim() === '') {
      problem(here, 'a policy needs a pattern');
      return [];
    }
    if (namesAnOwner(entry.pattern)) {
      problem(`${here}/pattern`, 'write the pattern without its owner; where it sits in the file supplies it');
    }
    for (const field of ['capacity', 'refillAmount', 'refillPeriodMs'] as const) {
      if (typeof entry[field] !== 'number' || !Number.isFinite(entry[field])) problem(`${here}/${field}`, `${field} is a number`);
    }
    const horizon = entry.horizonMs;
    if (horizon !== undefined && horizon !== null && (typeof horizon !== 'number' || !Number.isInteger(horizon) || horizon < 0)) {
      problem(`${here}/horizonMs`, 'horizonMs is a whole number of milliseconds, 0 or more');
    }
    return [
      {
        pattern: entry.pattern,
        capacity: Number(entry.capacity),
        refillAmount: Number(entry.refillAmount),
        refillPeriodMs: Number(entry.refillPeriodMs),
        returnsOnRelease: entry.returnsOnRelease === true,
        horizonMs: typeof horizon === 'number' ? horizon : null,
      },
    ];
  });
}

function arrayAt(value: unknown, at: string, problem: (path: string, message: string) => void): unknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    problem(at, 'a list');
    return [];
  }
  return value;
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

import { FALLBACK_TRIGGERS, PLUGIN_KINDS, type PluginSpec } from '@junction/shared/v1';

const NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** Every problem with one named plugin, as `field: message`. With `unresolved`, a secret still a `${…}` reference is taken on trust. */
export function pluginProblems(name: string, spec: unknown, options: { unresolved?: boolean } = {}): string[] {
  const problems: string[] = [];
  if (!NAME.test(name)) problems.push('name: lower case letters, digits, ".", "_" and "-", up to 64');
  const plugin = spec as Partial<PluginSpec> & Record<string, unknown>;
  if (!plugin || typeof plugin !== 'object') return [...problems, 'a plugin is a mapping with a `kind`'];
  if (!(PLUGIN_KINDS as readonly unknown[]).includes(plugin.kind)) return [...problems, `kind: one of ${PLUGIN_KINDS.join(', ')}`];

  const modelId = (value: unknown) => typeof value === 'string' && value.trim() !== '';
  switch (plugin.kind) {
    case 'fallback': {
      if (!Array.isArray(plugin.models) || plugin.models.length === 0 || !plugin.models.every(modelId)) problems.push('models: the model ids to try, in order');
      if (plugin.on !== undefined && (!Array.isArray(plugin.on) || plugin.on.some((trigger) => !(FALLBACK_TRIGGERS as readonly unknown[]).includes(trigger)))) {
        problems.push(`on: any of ${FALLBACK_TRIGGERS.join(', ')}`);
      }
      if (plugin.attemptsPerModel !== undefined && (!Number.isInteger(plugin.attemptsPerModel) || (plugin.attemptsPerModel as number) < 1)) {
        problems.push('attemptsPerModel: a whole number from 1');
      }
      const breaker = plugin.breaker;
      if (breaker !== undefined && breaker !== false) {
        if (typeof breaker !== 'object' || breaker === null) problems.push('breaker: `false`, or `{ failures?, windowMs?, cooldownMs? }`');
        else for (const [field, value] of Object.entries(breaker)) if (!Number.isInteger(value) || (value as number) < 1) problems.push(`breaker.${field}: a whole number from 1`);
      }
      break;
    }
    case 'routing': {
      if (!plugin.rules && !plugin.classifier) problems.push('a routing plugin needs `rules`, a `classifier`, or both');
      if (plugin.rules !== undefined) {
        if (!Array.isArray(plugin.rules)) problems.push('rules: a list');
        else
          plugin.rules.forEach((rule, index) => {
            if (!rule || typeof rule !== 'object' || !modelId(rule.model)) problems.push(`rules/${index}/model: the model to route to`);
            const when = rule?.when as Record<string, unknown> | undefined;
            if (!when || typeof when !== 'object') problems.push(`rules/${index}/when: the conditions, \`{}\` for always`);
            else
              for (const [field, value] of Object.entries(when)) {
                const numeric = field === 'maxPromptTokens' || field === 'minPromptTokens';
                const flag = field === 'tools' || field === 'outputSchema';
                if ((!numeric && !flag) || (numeric && typeof value !== 'number') || (flag && typeof value !== 'boolean')) {
                  problems.push(`rules/${index}/when/${field}: maxPromptTokens, minPromptTokens (numbers), tools, outputSchema (true/false)`);
                }
              }
          });
      }
      const classifier = plugin.classifier;
      if (classifier !== undefined) {
        if (!classifier || !modelId(classifier.model)) problems.push('classifier.model: the model that classifies');
        const choices = classifier?.models;
        if (!choices || typeof choices !== 'object' || Object.keys(choices).length < 2) problems.push('classifier.models: at least two model ids, each with a description');
        if (classifier?.minConfidence !== undefined && (typeof classifier.minConfidence !== 'number' || classifier.minConfidence < 0 || classifier.minConfidence > 1)) {
          problems.push('classifier.minConfidence: between 0 and 1');
        }
      }
      break;
    }
    case 'structured-output':
      if (!modelId(plugin.model)) problems.push('model: the model that writes the structured answer');
      break;
    case 'context': {
      const urlProblem = callbackUrlProblem(plugin.url, "the endpoint junction POSTs each turn's request to", 'the answer is sent to the model');
      if (urlProblem) problems.push(`url: ${urlProblem}`);
      const secretProblem = signingSecretProblem((plugin as { secret?: unknown }).secret, options);
      if (secretProblem) problems.push(`secret: ${secretProblem}`);
      if (plugin.timeoutMs !== undefined && (!Number.isInteger(plugin.timeoutMs) || (plugin.timeoutMs as number) < 100 || (plugin.timeoutMs as number) > 30_000)) {
        problems.push('timeoutMs: a whole number of milliseconds from 100 to 30000');
      }
      if (plugin.onError !== undefined && plugin.onError !== 'fail' && plugin.onError !== 'skip') problems.push('onError: fail or skip');
      if (plugin.cacheKey !== undefined && plugin.cacheKey !== 'ignore' && plugin.cacheKey !== 'include') problems.push('cacheKey: ignore or include');
      if (plugin.send !== undefined) {
        const send = plugin.send as { messages?: unknown } | null;
        const messages = send && typeof send === 'object' ? send.messages : undefined;
        const recent = messages && typeof messages === 'object' ? (messages as { recent?: unknown }).recent : undefined;
        if (!send || typeof send !== 'object') problems.push('send: `{ messages: all | none | { recent: N } }`');
        else if (messages !== undefined && messages !== 'all' && messages !== 'none' && !(Number.isInteger(recent) && (recent as number) >= 1)) {
          problems.push('send.messages: all, none, or { recent: N } with N from 1');
        }
      }
      break;
    }
    case 'cache':
      if (plugin.ttlSeconds !== undefined && (!Number.isInteger(plugin.ttlSeconds) || (plugin.ttlSeconds as number) < 1)) {
        problems.push('ttlSeconds: a whole number from 1');
      }
      if (plugin.scopeFrom !== undefined && (!Array.isArray(plugin.scopeFrom) || plugin.scopeFrom.some((key) => typeof key !== 'string' || key === ''))) {
        problems.push('scopeFrom: a list of run metadata keys');
      }
      break;
  }
  return problems;
}

const REFERENCE = /^\$\{(env|ssm|aws-sm):[^}]+\}$/;

/**
 * What is wrong with an endpoint junction calls back on, or null: https, or
 * http on localhost or a cluster host, since what goes over it (a turn's
 * block, a key) is not for anyone between. Shared by context plugins and
 * credential lookups.
 */
export function callbackUrlProblem(value: unknown, what: string, why: string): string | null {
  const url = typeof value === 'string' ? parseUrl(value) : null;
  if (!url) return what;
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && localHost(url.hostname))) {
    return `https, or http on localhost or a .svc.cluster.local host; ${why}`;
  }
  return null;
}

/** What is wrong with the secret a callback's requests are signed with, or null. */
export function signingSecretProblem(value: unknown, options: { unresolved?: boolean } = {}): string | null {
  if (typeof value !== 'string' || value.trim() === '') return 'what signs each request; a reference (env, ssm or aws-sm), resolved at load';
  if (!options.unresolved && REFERENCE.test(value)) return 'the reference did not resolve';
  return null;
}

function parseUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

function localHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname.endsWith('.svc.cluster.local');
}

/**
 * A map of named plugins, or every problem with it. A context plugin's
 * `secret` comes back apart from its spec, under `secrets`: the spec is what
 * a run carries and `GET /v1/plugins` lists, and neither may hold it.
 */
export function parsePlugins(
  raw: unknown,
  at = '/plugins',
  options: { unresolved?: boolean } = {},
): { plugins: Record<string, PluginSpec>; secrets: Record<string, string>; problems: { path: string; message: string }[] } {
  const plugins: Record<string, PluginSpec> = {};
  const secrets: Record<string, string> = {};
  const problems: { path: string; message: string }[] = [];
  if (raw === undefined || raw === null) return { plugins, secrets, problems };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { plugins, secrets, problems: [{ path: at, message: 'plugins map a name to a plugin' }] };
  for (const [name, spec] of Object.entries(raw)) {
    const found = pluginProblems(name, spec, options);
    if (found.length > 0) {
      problems.push({ path: `${at}/${name}`, message: found.join('; ') });
      continue;
    }
    if ((spec as PluginSpec).kind === 'context') {
      const { secret, ...rest } = spec as PluginSpec & { secret: string };
      secrets[name] = secret;
      plugins[name] = rest as PluginSpec;
    } else plugins[name] = spec as PluginSpec;
  }
  return { plugins, secrets, problems };
}

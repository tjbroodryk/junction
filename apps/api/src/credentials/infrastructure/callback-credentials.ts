import type { CredentialLookupAnswer, CredentialLookupRequest } from '@junction/shared/v1';
import type { CredentialLookupConfig } from '../../deployment/domain/config.js';
import { ErrorKinds, HarnessError } from '../../harness/domain/errors.js';
import { MissingProviderCredential, callbackSignature } from '../../kernel/index.js';
import { Metrics } from '../../observability/metrics.js';
import type { CredentialCallbacks, LookedUpKey } from '../application/credential-callbacks.js';

/** An answer bigger than this is not a key. */
const MAX_ANSWER_BYTES = 64 * 1024;
const MAX_KEPT = 10_000;

interface Kept {
  until: number;
  key: Omit<LookedUpKey, 'cached'>;
}

/**
 * Asks a credential lookup's endpoint for a key: the deployment config's
 * `platform.credentialLookups`, by name. Signed as a context plugin's
 * request is, with the lookup's timeout.
 *
 * Memory only. An answer is kept for its `ttlSec`, at most the lookup's
 * `cacheTtlSec`, keyed by lookup, tenant and credential, and bounded, the
 * oldest going first. Calls that miss together share one request. Nothing
 * is written anywhere: a restarted pod, or a Lambda cold start, asks again.
 * The key is never in an error, a log or a metric.
 */
export class CallbackCredentials implements CredentialCallbacks {
  private readonly kept = new Map<string, Kept>();
  private readonly asking = new Map<string, Promise<Omit<LookedUpKey, 'cached'>>>();

  constructor(
    private readonly lookups: Record<string, CredentialLookupConfig>,
    private readonly options: { fetch?: typeof fetch; now?: () => number } = {},
  ) {}

  async key(lookup: string, request: CredentialLookupRequest): Promise<LookedUpKey> {
    const config = this.lookups[lookup];
    if (!config) {
      // The config was checked at load; a row naming a lookup that has since been taken out of it.
      throw new MissingProviderCredential(request.provider, `Credential "${request.credential}" is from the lookup "${lookup}", which this install no longer defines.`);
    }
    const at = cacheKey(lookup, request.tenantId, request.credential);
    const kept = this.kept.get(at);
    if (kept && kept.until > this.now()) {
      Metrics.CredentialCallbackCache.inc({ lookup, result: 'hit' });
      return { ...kept.key, cached: true };
    }
    Metrics.CredentialCallbackCache.inc({ lookup, result: 'miss' });
    let asking = this.asking.get(at);
    if (!asking) {
      asking = this.ask(lookup, config, request, at).finally(() => this.asking.delete(at));
      this.asking.set(at, asking);
    }
    return { ...(await asking), cached: false };
  }

  /** Drops a kept key, so the next call asks the lookup again: the provider refused it. */
  forget(lookup: string, tenantId: string, credential: string): void {
    this.kept.delete(cacheKey(lookup, tenantId, credential));
  }

  private async ask(lookup: string, config: CredentialLookupConfig, request: CredentialLookupRequest, at: string): Promise<Omit<LookedUpKey, 'cached'>> {
    const body = JSON.stringify(request);
    const started = this.now();
    const timeout = AbortSignal.timeout(config.timeoutMs);
    const named = `The credential lookup "${lookup}"`;
    let response: Response;
    try {
      response = await (this.options.fetch ?? fetch)(config.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-junction-signature': callbackSignature(config.secret, body, started) },
        body,
        signal: timeout,
      });
    } catch (error) {
      this.observe(lookup, started, 'failed');
      const why = timeout.aborted ? `did not answer within ${config.timeoutMs}ms` : `could not be reached (${error instanceof Error ? error.message : String(error)})`;
      throw HarnessError.retryable(ErrorKinds.CredentialUnavailable, `${named} ${why}.`, { cause: error });
    }

    if (response.status === 404) {
      this.observe(lookup, started, 'missing');
      throw new MissingProviderCredential(request.provider, `${named} has no key for credential "${request.credential}" of tenant "${request.tenantId}".`);
    }
    if (response.status >= 500 || response.status === 429 || response.status === 408) {
      this.observe(lookup, started, 'failed');
      throw HarnessError.retryable(ErrorKinds.CredentialUnavailable, `${named} answered ${response.status}.`);
    }
    if (!response.ok) {
      this.observe(lookup, started, 'failed');
      throw HarnessError.terminal(
        ErrorKinds.CredentialRefused,
        `${named} refused the request with ${response.status}; check that it verifies the signature with the lookup's secret.`,
      );
    }

    const answer = parse(await response.text());
    if (typeof answer === 'string') {
      this.observe(lookup, started, 'failed');
      throw HarnessError.retryable(ErrorKinds.CredentialUnavailable, `${named} answered with ${answer}.`);
    }
    this.observe(lookup, started, 'ok');

    const key = { apiKey: answer.apiKey, payer: answer.payer ?? 'tenant', headers: answer.headers ?? {} } as const;
    const ttlSec = Math.min(answer.ttlSec ?? config.cacheTtlSec, config.cacheTtlSec);
    if (ttlSec > 0) {
      if (this.kept.size >= MAX_KEPT) {
        const oldest = this.kept.keys().next().value;
        if (oldest !== undefined) this.kept.delete(oldest);
      }
      this.kept.set(at, { until: this.now() + ttlSec * 1_000, key });
    }
    return key;
  }

  private observe(lookup: string, started: number, outcome: 'ok' | 'missing' | 'failed'): void {
    Metrics.CredentialCallback.observe({ lookup, outcome }, (this.now() - started) / 1_000);
  }

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }
}

function cacheKey(lookup: string, tenantId: string, credential: string): string {
  return `${lookup}\u0000${tenantId}\u0000${credential}`;
}

/** The answer, or what is wrong with it (never quoting it: it may hold the key). */
function parse(text: string): CredentialLookupAnswer | string {
  if (text.length > MAX_ANSWER_BYTES) return `${text.length} bytes, more than a key`;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return 'something that is not JSON';
  }
  const answer = value as Partial<CredentialLookupAnswer> | null;
  if (!answer || typeof answer !== 'object' || typeof answer.apiKey !== 'string' || answer.apiKey === '') return 'no `apiKey`';
  if (answer.ttlSec !== undefined && (!Number.isInteger(answer.ttlSec) || answer.ttlSec < 0)) return 'a `ttlSec` that is not a whole number of seconds, 0 or more';
  if (answer.payer !== undefined && answer.payer !== 'tenant' && answer.payer !== 'platform') return 'a `payer` that is neither tenant nor platform';
  if (answer.headers !== undefined && (typeof answer.headers !== 'object' || answer.headers === null || Object.values(answer.headers).some((value) => typeof value !== 'string'))) {
    return '`headers` that are not a map of strings';
  }
  return answer as CredentialLookupAnswer;
}

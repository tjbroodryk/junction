import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import type { CredentialLookupAnswer, CredentialLookupRequest } from '@junction/shared/v1';
import { credentialLookupHandler } from '@junction/sdk';
import { CallbackCredentials } from '../../src/credentials/infrastructure/callback-credentials.js';
import type { CredentialLookupConfig } from '../../src/deployment/domain/config.js';
import { HarnessError } from '../../src/harness/domain/errors.js';
import { MissingProviderCredential } from '../../src/kernel/index.js';

/** The client against a real endpoint on localhost, which checks signatures the way a caller's would, with the SDK's handler. */
describe('credential lookups over HTTP', () => {
  const SECRET = 'lookup-secret';
  let answer: (request: CredentialLookupRequest) => CredentialLookupAnswer | null = () => ({ apiKey: 'sk-1' });
  let status: number | null = null;
  let delayMs = 0;
  const seen: CredentialLookupRequest[] = [];
  const handle = credentialLookupHandler({
    secret: SECRET,
    resolve: (request) => {
      seen.push(request);
      return answer(request);
    },
  });
  const server = Bun.serve({
    port: 0,
    fetch: async (request) => {
      if (delayMs > 0) await Bun.sleep(delayMs);
      if (status !== null) return new Response('down', { status });
      return handle(request);
    },
  });
  const url = `http://localhost:${server.port}/junction/credentials`;
  const config = (extra: Partial<CredentialLookupConfig> = {}): Record<string, CredentialLookupConfig> => ({
    app: { kind: 'callback', url, secret: SECRET, timeoutMs: 2_000, cacheTtlSec: 300, ...extra },
  });
  const request: CredentialLookupRequest = { tenantId: 'user-123', provider: 'anthropic', credential: 'anthropic', runId: 'run_1', rootRunId: 'run_1' };

  beforeEach(() => {
    answer = () => ({ apiKey: 'sk-1' });
    status = null;
    delayMs = 0;
    seen.length = 0;
  });
  afterAll(() => server.stop(true));

  test('a signed request the endpoint verifies, and the key kept for its ttl, then asked for again', async () => {
    // Real time to start, since requests are signed with it; moved on by less than the endpoint's 5-minute tolerance.
    let now = Date.now();
    const client = new CallbackCredentials(config(), { now: () => now });
    answer = () => ({ apiKey: 'sk-1', ttlSec: 60, payer: 'tenant', headers: { 'x-gateway': 'g' } });
    expect(await client.key('app', request)).toEqual({ apiKey: 'sk-1', payer: 'tenant', headers: { 'x-gateway': 'g' }, cached: false });
    expect(seen).toEqual([request]);
    expect(await client.key('app', request)).toMatchObject({ apiKey: 'sk-1', cached: true });
    expect(seen).toHaveLength(1);
    now += 61_000;
    answer = () => ({ apiKey: 'sk-2' });
    expect(await client.key('app', request)).toMatchObject({ apiKey: 'sk-2', cached: false });
    expect(seen).toHaveLength(2);
  });

  test("a ttl of 0 is asked for every call, and an answer's ttl never outlasts the lookup's cacheTtlSec", async () => {
    let now = Date.now();
    const client = new CallbackCredentials(config({ cacheTtlSec: 10 }), { now: () => now });
    answer = () => ({ apiKey: 'sk-1', ttlSec: 0 });
    await client.key('app', request);
    await client.key('app', request);
    expect(seen).toHaveLength(2);
    answer = () => ({ apiKey: 'sk-1', ttlSec: 3_600 });
    await client.key('app', { ...request, tenantId: 'other' });
    now += 11_000;
    await client.key('app', { ...request, tenantId: 'other' });
    expect(seen).toHaveLength(4);
  });

  test('calls that miss together make one request', async () => {
    const client = new CallbackCredentials(config());
    delayMs = 50;
    const keys = await Promise.all(Array.from({ length: 20 }, () => client.key('app', request)));
    expect(new Set(keys.map((key) => key.apiKey))).toEqual(new Set(['sk-1']));
    expect(seen).toHaveLength(1);
  });

  test('forget drops a kept key, so the next call asks again', async () => {
    const client = new CallbackCredentials(config());
    await client.key('app', request);
    client.forget('app', request.tenantId, request.credential);
    expect(await client.key('app', request)).toMatchObject({ cached: false });
    expect(seen).toHaveLength(2);
  });

  test('404 is a missing credential; a 500 or a timeout is retried; a refused signature is final', async () => {
    answer = () => null;
    await expect(new CallbackCredentials(config()).key('app', request)).rejects.toBeInstanceOf(MissingProviderCredential);

    status = 503;
    const unavailable = await new CallbackCredentials(config()).key('app', request).catch((error: unknown) => error);
    expect(unavailable).toBeInstanceOf(HarnessError);
    expect(unavailable).toMatchObject({ kind: 'credential_unavailable', terminal: false });

    status = null;
    delayMs = 300;
    const slow = await new CallbackCredentials(config({ timeoutMs: 100 })).key('app', request).catch((error: unknown) => error);
    expect(slow).toMatchObject({ kind: 'credential_unavailable', terminal: false });
    expect(String((slow as Error).message)).toContain('did not answer within 100ms');

    delayMs = 0;
    const forged = await new CallbackCredentials(config({ secret: 'not-the-secret' })).key('app', request).catch((error: unknown) => error);
    expect(forged).toMatchObject({ kind: 'credential_refused', terminal: true });
  });

  test('a failure is never kept, and the key is in no error', async () => {
    const client = new CallbackCredentials(config());
    answer = () => ({ apiKey: 'sk-secret-value', ttlSec: -1 });
    const bad = await client.key('app', request).catch((error: unknown) => error);
    expect(bad).toMatchObject({ kind: 'credential_unavailable' });
    expect(String((bad as Error).message)).not.toContain('sk-secret-value');
    answer = () => ({ apiKey: 'sk-1' });
    expect(await client.key('app', request)).toMatchObject({ apiKey: 'sk-1', cached: false });
  });
});

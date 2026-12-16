import { describe, expect, test } from 'bun:test';
import type { CredentialLookupRequest } from '@junction/shared/v1';
import { signCallbackBody } from '../src/context.js';
import { credentialLookupHandler } from '../src/credentials.js';

const SECRET = 'lookup-secret';
const NOW = 1_792_100_000_000;
const request: CredentialLookupRequest = { tenantId: 'user-123', provider: 'anthropic', credential: 'anthropic', runId: 'run_1', rootRunId: 'run_1' };

function signed(body: string, at = NOW): Request {
  const t = Math.floor(at / 1_000);
  return new Request('https://app.internal/junction/credentials', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-junction-signature': `t=${t},v1=${signCallbackBody(SECRET, t, body)}` },
    body,
  });
}

describe('the credential lookup handler', () => {
  test("answers a signed request with the tenant's key, and 404 when it has none", async () => {
    const seen: CredentialLookupRequest[] = [];
    const handle = credentialLookupHandler({
      secret: SECRET,
      now: () => NOW,
      resolve: (incoming) => {
        seen.push(incoming);
        return incoming.tenantId === 'user-123' ? { apiKey: 'sk-ant-user-123', ttlSec: 60 } : null;
      },
    });
    const found = await handle(signed(JSON.stringify(request)));
    expect(found.status).toBe(200);
    expect(await found.json()).toEqual({ apiKey: 'sk-ant-user-123', ttlSec: 60 });
    expect(seen[0]).toEqual(request);

    const none = await handle(signed(JSON.stringify({ ...request, tenantId: 'someone-else' })));
    expect(none.status).toBe(404);
  });

  test('refuses a forged or stale signature with 401 and a non-JSON body with 400, never asking resolve', async () => {
    let asked = 0;
    const handle = credentialLookupHandler({
      secret: SECRET,
      now: () => NOW,
      resolve: () => {
        asked += 1;
        return { apiKey: 'k' };
      },
    });
    const forged = new Request('https://app.internal/junction/credentials', { method: 'POST', headers: { 'x-junction-signature': 't=1,v1=00' }, body: '{}' });
    expect((await handle(forged)).status).toBe(401);
    expect((await handle(signed(JSON.stringify(request), NOW - 600_000))).status).toBe(401);
    expect((await handle(signed('not json'))).status).toBe(400);
    expect(asked).toBe(0);
  });
});

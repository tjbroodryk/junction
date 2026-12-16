import { describe, expect, test } from 'bun:test';
import { Junction } from '../src/index.js';

/** Records what the client sends and answers each route with a canned body. */
function fakeServer() {
  const requests: { method: string; path: string; search: string; tenant: string | null; body?: unknown }[] = [];
  const policy = { id: 'pol_1', pattern: 'acme::docs:search', layer: 'tenant', capacity: 5, refillAmount: 5, refillPeriodMs: 1000, returnsOnRelease: false, horizonMs: null, createdAt: 't', updatedAt: 't' };
  const fetcher = (async (url: string, init: RequestInit = {}) => {
    const { pathname, search } = new URL(url);
    const headers = new Headers(init.headers);
    requests.push({ method: init.method ?? 'GET', path: pathname, search, tenant: headers.get('junction-tenant'), ...(init.body ? { body: JSON.parse(String(init.body)) } : {}) });
    if (pathname === '/v1/policies/resolve') return Response.json({ resourceKey: 'acme::docs:search', policy, availableTokens: 5 });
    if (init.method === 'DELETE') return new Response(null, { status: 204 });
    if (init.method === 'PUT') return Response.json(policy);
    return Response.json([policy]);
  }) as unknown as typeof fetch;
  return { requests, fetcher };
}

describe('policies', () => {
  test('reads and writes go to /v1/policies under the tenant header', async () => {
    const { requests, fetcher } = fakeServer();
    const acme = new Junction({ apiKey: 'k', fetch: fetcher }).tenant('acme');
    expect((await acme.policies.list()).map((p) => p.pattern)).toEqual(['acme::docs:search']);
    expect((await acme.policies.resolve('docs:search')).availableTokens).toBe(5);
    const written = await acme.policies.put({ pattern: 'docs:search', capacity: 5, refillAmount: 5, refillPeriodMs: 1000 });
    expect(written.layer).toBe('tenant');
    await acme.policies.delete('docs:search');
    expect(requests.map((r) => [r.method, r.path + r.search, r.tenant])).toEqual([
      ['GET', '/v1/policies', 'acme'],
      ['GET', '/v1/policies/resolve?key=docs%3Asearch', 'acme'],
      ['PUT', '/v1/policies', 'acme'],
      ['DELETE', '/v1/policies?pattern=docs%3Asearch', 'acme'],
    ]);
    expect(requests[2]?.body).toEqual({ pattern: 'docs:search', capacity: 5, refillAmount: 5, refillPeriodMs: 1000 });
  });

  test('one service client makes a client per tenant', async () => {
    const { requests, fetcher } = fakeServer();
    const junction = new Junction({ apiKey: 'k', fetch: fetcher });
    await junction.tenant('globex').policies.put({ pattern: 'docs:search', capacity: 1, refillAmount: 0, refillPeriodMs: 1000, returnsOnRelease: true });
    await junction.tenant('acme').policies.list();
    expect(requests.map((r) => [r.method, r.path, r.tenant])).toEqual([
      ['PUT', '/v1/policies', 'globex'],
      ['GET', '/v1/policies', 'acme'],
    ]);
  });
});

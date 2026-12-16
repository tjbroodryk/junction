import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import type { CredentialLookupAnswer, CredentialLookupRequest, RunDetail } from '@junction/shared/v1';
import { credentialLookupHandler } from '@junction/sdk';
import { sql } from 'drizzle-orm';
import { TEST_URL, closeTestPool, testDb, truncateAll } from '../support/database.js';
import { SERVICE_KEY, serviceHeaders } from '../support/service.js';

/**
 * Credential lookups end to end, on one install: the API booted from a
 * deployment config whose platform `anthropic` credential is `from` a
 * lookup, beside a tenant whose own credential is a stored key. Two local
 * servers stand in for the world outside: the caller's lookup endpoint
 * (the SDK's `credentialLookupHandler`, so signatures are checked as a
 * caller's would be) and Anthropic's API, which answers only to the keys it
 * is told and records which it was called with.
 *
 *   TEST_DATABASE_URL=postgres://junction:junction@localhost:5434/junction_test \
 *     bun test test/app/credential-callback.test.ts
 */
describe('credentials from a lookup, end to end', () => {
  const SECRET = 'lookup-secret-e2e';
  let app: INestApplication | null = null;
  let base = '';

  // ── the caller's lookup endpoint ─────────────────────────────────────────
  /** What it answers, by tenant: a key, or a status (404: none; 500: down). */
  const lookupAnswers = new Map<string, CredentialLookupAnswer | number>();
  const lookups: CredentialLookupRequest[] = [];
  const handle = credentialLookupHandler({
    secret: SECRET,
    resolve: (request) => {
      const answer = lookupAnswers.get(request.tenantId);
      return typeof answer === 'object' ? answer : null;
    },
  });
  const lookupServer = Bun.serve({
    port: 0,
    fetch: async (request) => {
      const body = await request.clone().text();
      const asked = JSON.parse(body) as CredentialLookupRequest;
      lookups.push(asked);
      const answer = lookupAnswers.get(asked.tenantId);
      if (typeof answer === 'number' && answer !== 404) return new Response('down', { status: answer });
      return handle(request);
    },
  });

  // ── Anthropic's Messages API, streamed ───────────────────────────────────
  /** The keys it accepts; any other is a 401, as a revoked key would be. */
  const accepted = new Set<string>();
  const providerCalls: string[] = [];
  const providerServer = Bun.serve({
    port: 0,
    fetch: (request) => {
      const key = request.headers.get('x-api-key') ?? '';
      providerCalls.push(key);
      if (!accepted.has(key)) {
        return Response.json({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }, { status: 401 });
      }
      return new Response(anthropicStream('hello from the fake provider'), { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  const providerUrl = `http://localhost:${providerServer.port}/v1`;

  const call = async <T>(method: string, path: string, tenant: string, body?: unknown): Promise<{ status: number; body: T }> => {
    const response = await fetch(`${base}/v1${path}`, { method, headers: serviceHeaders(tenant), ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await response.text();
    return { status: response.status, body: (text ? JSON.parse(text) : undefined) as T };
  };

  const agent = {
    kind: 'agent',
    name: 'e2e',
    model: 'claude-haiku-5-5',
    compaction: 'off',
    // Retries in milliseconds, not the default 10 s, so a retried step lands inside the test.
    retry: { maxAttempts: 4, initialDelayMs: 50, maxDelayMs: 200 },
  };

  /** Starts a run for `tenant` and waits for it to end. */
  const run = async (tenant: string): Promise<RunDetail> => {
    const started = await call<RunDetail>('POST', '/runs', tenant, { definition: agent, input: 'say hello' });
    expect(started.status).toBe(201);
    for (let tries = 0; tries < 400; tries += 1) {
      const { body } = await call<RunDetail>('GET', `/runs/${started.body.id}`, tenant);
      if (body.status === 'completed' || body.status === 'failed' || body.status === 'cancelled') return body;
      await Bun.sleep(25);
    }
    throw new Error(`run ${started.body.id} for ${tenant} never ended`);
  };

  const askedFor = (tenant: string) => lookups.filter((request) => request.tenantId === tenant);

  beforeAll(async () => {
    await truncateAll();
    const file = join(await mkdtemp(join(tmpdir(), 'junction-lookup-')), 'junction.yaml');
    await writeFile(
      file,
      `
version: 1
platform:
  credentialLookups:
    app: { kind: callback, url: "http://localhost:${lookupServer.port}/junction/credentials", secret: "${SECRET}", cacheTtlSec: 300 }
  credentials:
    anthropic: { from: app, baseUrl: "${providerUrl}" }
tenants:
  - id: stored-co
    credentials:
      anthropic: { apiKey: "sk-stored-co", baseUrl: "${providerUrl}" }
`,
    );
    Object.assign(process.env, {
      DATABASE_URL: TEST_URL,
      JUNCTION_SCHEDULER: 'local',
      JUNCTION_EVENT_BUS: 'memory',
      JUNCTION_API_KEY: SERVICE_KEY,
      JUNCTION_VAULT: 'postgres',
      JUNCTION_VAULT_KEY: randomBytes(32).toString('base64'),
      JUNCTION_DEPLOYMENT_CONFIG: file,
    });
    const { NestFactory } = await import('@nestjs/core');
    const { AppModule } = await import('../../src/app.module.js');
    app = await NestFactory.create(AppModule.forRoot(), { logger: false });
    app.setGlobalPrefix('v1');
    await app.listen(0);
    base = (await app.getUrl()).replace('[::1]', 'localhost');
  });

  afterAll(async () => {
    await app?.close();
    delete process.env.JUNCTION_DEPLOYMENT_CONFIG;
    lookupServer.stop(true);
    providerServer.stop(true);
    await closeTestPool();
  });

  test("a run calls the provider with the key the lookup gave for its tenant, told which run it is for", async () => {
    lookupAnswers.set('user-123', { apiKey: 'sk-cb-user-123' });
    accepted.add('sk-cb-user-123');
    const done = await run('user-123');
    expect(done.status).toBe('completed');
    expect(providerCalls).toContain('sk-cb-user-123');
    expect(askedFor('user-123')).toEqual([{ tenantId: 'user-123', provider: 'anthropic', credential: 'anthropic', runId: done.id, rootRunId: done.id }]);
  });

  test("a tenant with a stored key of its own uses that, on the same install, and the lookup is never asked for it", async () => {
    accepted.add('sk-stored-co');
    const done = await run('stored-co');
    expect(done.status).toBe('completed');
    expect(providerCalls.at(-1)).toBe('sk-stored-co');
    expect(askedFor('stored-co')).toEqual([]);
  });

  test('the key is kept in memory for its ttl: the next run does not ask again', async () => {
    const before = askedFor('user-123').length;
    expect((await run('user-123')).status).toBe('completed');
    expect(askedFor('user-123')).toHaveLength(before);
  });

  test('a key rotated at the caller: the provider refuses the kept one, the step asks the lookup again and goes on', async () => {
    lookupAnswers.set('rotating', { apiKey: 'sk-cb-rot-1' });
    accepted.add('sk-cb-rot-1');
    expect((await run('rotating')).status).toBe('completed');

    // Rotated: the caller hands out the new key, and the old one is revoked at the provider.
    lookupAnswers.set('rotating', { apiKey: 'sk-cb-rot-2' });
    accepted.delete('sk-cb-rot-1');
    accepted.add('sk-cb-rot-2');
    const callsBefore = providerCalls.length;
    const done = await run('rotating');
    expect(done.status).toBe('completed');
    expect(providerCalls.slice(callsBefore)).toEqual(['sk-cb-rot-1', 'sk-cb-rot-2']);
    expect(askedFor('rotating')).toHaveLength(2);
  });

  test("a bad key just handed out is the provider's refusal, final: no loop of asking", async () => {
    lookupAnswers.set('bad-key', { apiKey: 'sk-cb-revoked' });
    const done = await run('bad-key');
    expect(done.status).toBe('failed');
    expect(done.error?.kind).toBe('provider_auth');
    expect(askedFor('bad-key')).toHaveLength(1);
  });

  test('a tenant the lookup has no key for fails, naming the credential', async () => {
    lookupAnswers.set('no-key', 404);
    const done = await run('no-key');
    expect(done.status).toBe('failed');
    expect(done.error?.message).toContain('has no key for credential "anthropic" of tenant "no-key"');
  });

  test('the lookup down: the step retries, and goes on once it is back', async () => {
    lookupAnswers.set('flaky', 503);
    accepted.add('sk-cb-flaky');
    // Back after the first two asks.
    const backAfter = setInterval(() => {
      if (askedFor('flaky').length >= 2) {
        lookupAnswers.set('flaky', { apiKey: 'sk-cb-flaky' });
        clearInterval(backAfter);
      }
    }, 5);
    const done = await run('flaky');
    clearInterval(backAfter);
    expect(done.status).toBe('completed');
    expect(askedFor('flaky').length).toBeGreaterThanOrEqual(3);
    expect(providerCalls.at(-1)).toBe('sk-cb-flaky');
  });

  test('no key from a lookup is written anywhere: not the credential, the vault, the runs, the steps or the stream', async () => {
    const tables = ['provider_credential', 'secret', 'run', 'frame', 'frame_event', 'interrupt', 'stream_log', 'message'];
    for (const table of tables) {
      const found = await testDb().execute<{ n: number }>(sql.raw(`SELECT count(*)::int AS n FROM ${table} t WHERE to_jsonb(t)::text LIKE '%sk-cb-%'`));
      expect({ table, rows: found.rows[0]?.n }).toEqual({ table, rows: 0 });
    }
    // The stored one is in the vault, sealed.
    const stored = await testDb().execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM secret`);
    expect(stored.rows[0]?.n).toBe(1);
  });
});

/** A one-text-block answer as Anthropic streams it. */
function anthropicStream(text: string): string {
  const events: [string, unknown][] = [
    ['message_start', { type: 'message_start', message: { id: 'msg_e2e', type: 'message', role: 'assistant', model: 'claude-haiku-5-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 1 } } }],
    ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
    ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 4 } }],
    ['message_stop', { type: 'message_stop' }],
  ];
  return events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join('');
}

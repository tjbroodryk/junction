import { describe, expect, test } from 'bun:test';
import type { TurnContextRequest } from '@junction/shared/v1';
import { z } from 'zod';
import { agent } from '../src/agent.js';
import { contextHandler, signCallbackBody, skill, verifyCallbackRequest } from '../src/context.js';
import { tools } from '../src/tools.js';

const SECRET = 'top-secret';
const NOW = 1_792_100_000_000;
const request: TurnContextRequest = {
  tenantId: 'ten_1',
  runId: 'run_1',
  rootRunId: 'run_1',
  conversationId: 'conv_1',
  process: { kind: 'agent', name: 'analyst' },
  turn: 1,
  attempt: 1,
  model: 'primary',
  tools: [],
  metadata: { userId: 'u1' },
  messages: [{ id: 'u1', role: 'user', parts: [{ type: 'text', text: 'how many rows?' }] }],
};

function signed(body: string, at = NOW): Request {
  const t = Math.floor(at / 1_000);
  return new Request('https://app.internal/junction/context', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-junction-signature': `t=${t},v1=${signCallbackBody(SECRET, t, body)}` },
    body,
  });
}

describe('verifying a context callback request', () => {
  const body = JSON.stringify(request);
  const t = Math.floor(NOW / 1_000);
  const headers = { 'X-Junction-Signature': `t=${t},v1=${signCallbackBody(SECRET, t, body)}` };

  test('a request junction signed verifies, from a Headers or a record, whatever the header\'s case', () => {
    expect(verifyCallbackRequest(SECRET, headers, body, { now: () => NOW })).toBe(true);
    expect(verifyCallbackRequest(SECRET, signed(body).headers, body, { now: () => NOW })).toBe(true);
  });

  test('a changed body, another secret, an old timestamp or no header does not', () => {
    expect(verifyCallbackRequest(SECRET, headers, `${body} `, { now: () => NOW })).toBe(false);
    expect(verifyCallbackRequest('other', headers, body, { now: () => NOW })).toBe(false);
    expect(verifyCallbackRequest(SECRET, headers, body, { now: () => NOW + 10 * 60_000 })).toBe(false);
    expect(verifyCallbackRequest(SECRET, {}, body, { now: () => NOW })).toBe(false);
    expect(verifyCallbackRequest(SECRET, { 'x-junction-signature': 't=abc,v1=' }, body, { now: () => NOW })).toBe(false);
  });
});

describe('skills', () => {
  const runQuery = tools.direct('run_query', { input: z.object({ sql: z.string() }), execute: async () => [{ count: 1 }] });
  const sql = skill({ name: 'sql', instructions: 'Write SQL against the schema.', facts: ['Tables are in the `app` schema.'], tools: [runQuery] });

  test('render as a before message and offer their tools as definitions', () => {
    const message = sql.message();
    expect(message.role).toBe('user');
    expect((message.parts[0] as { text: string }).text).toBe('# Skill: sql\n\nWrite SQL against the schema.\n\nFacts:\n- Tables are in the `app` schema.');
    expect<unknown[]>(sql.definitions()).toEqual([runQuery.definition]);
  });

  test('an agent carries their handlers without sending their definitions', () => {
    const search = tools.direct('search', { input: z.object({ q: z.string() }), execute: async () => [] });
    const analyst = agent({ name: 'analyst', model: 'primary', plugins: ['app'], tools: [search], skills: [sql] });
    expect(analyst.definition.tools?.map((tool) => tool.name)).toEqual(['search']);
    expect(analyst.tools.map((tool) => tool.definition.name)).toEqual(['search', 'run_query']);
    expect(analyst.tools[1]?.execute).toBe(runQuery.execute);
  });

  test('a skill\'s tools are direct', () => {
    const sub = tools.agent('helper', agent({ name: 'helper', model: 'primary' }));
    expect(() => skill({ name: 'x', instructions: 'y', tools: [sub as never] })).toThrow('direct tools');
  });
});

describe('the context handler', () => {
  test('answers a signed request with what resolve returns', async () => {
    const seen: TurnContextRequest[] = [];
    const handle = contextHandler({
      secret: SECRET,
      now: () => NOW,
      resolve: (incoming) => {
        seen.push(incoming);
        return { after: [{ id: 's', role: 'user', parts: [{ type: 'text', text: 'Schema: t(a int)' }] }] };
      },
    });
    const response = await handle(signed(JSON.stringify(request)));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ after: [{ id: 's', role: 'user', parts: [{ type: 'text', text: 'Schema: t(a int)' }] }] });
    expect(seen[0]).toEqual(request);
  });

  test('refuses a bad signature with 401, a non-JSON body with 400, and a bad answer with 500', async () => {
    const handle = contextHandler({ secret: SECRET, now: () => NOW, resolve: () => ({ before: [{ id: 'a', role: 'assistant', parts: [{ type: 'text', text: 'no' }] }] }) });
    const forged = new Request('https://app.internal/junction/context', { method: 'POST', headers: { 'x-junction-signature': 't=1,v1=00' }, body: '{}' });
    expect((await handle(forged)).status).toBe(401);
    expect((await handle(signed('{not json'))).status).toBe(400);
    const bad = await handle(signed(JSON.stringify(request)));
    expect(bad.status).toBe(500);
    expect(await bad.json()).toMatchObject({ problems: [{ path: '/before/0/role' }] });
  });

  test('nothing from resolve is a turn with no block', async () => {
    const handle = contextHandler({ secret: SECRET, now: () => NOW, resolve: () => undefined });
    const response = await handle(signed(JSON.stringify(request)));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({});
  });
});

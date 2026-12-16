import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { PgUnitOfWork } from '../../src/database/unit-of-work.js';
import type { PolicyStore } from '../../src/limits/application/policy-store.js';
import type { PolicySpec } from '../../src/limits/domain/policy.js';
import { MemoryPolicyStore } from '../../src/limits/infrastructure/memory/memory-policy-store.js';
import { PostgresPolicyStore } from '../../src/limits/infrastructure/postgres/postgres-policy-store.js';
import { closeTestPool, seedTenant, testDb, truncateAll } from '../support/database.js';

const rate = (pattern: string, capacity = 10): PolicySpec => ({ pattern, capacity, refillAmount: 1, refillPeriodMs: 1_000 });

/**
 * The same policies, the same keys, both stores: the memory store's match
 * (`governingOf`) has to pick what the take's SQL picks, or a test on the
 * memory world proves nothing about an install.
 */
const POLICIES: PolicySpec[] = [
  rate('acme::llm::*'),
  rate('acme::llm::anthropic::*'),
  rate('acme::user:u_42'),
  rate('defaults::*'),
  rate('defaults::llm::openai::gpt-5::*'),
  rate('defaults::tool::*'),
  rate('acme::tool::*'),
  rate('acme::tool-queue::*'),
  rate('platform::llm::*'),
];

const KEYS: Record<string, string | null> = {
  'acme::llm::anthropic::claude::output-tokens': 'acme::llm::anthropic::*',
  // More specific measured without the owner: the default wins over the tenant's catch-all.
  'acme::llm::openai::gpt-5::api-call': 'defaults::llm::openai::gpt-5::*',
  'acme::llm::google::gemini::api-call': 'acme::llm::*',
  // On a tie the tenant's own beats the default.
  'acme::tool::search': 'acme::tool::*',
  'globex::tool::search': 'defaults::tool::*',
  'globex::anything': 'defaults::*',
  // `_` is literal, not LIKE's single character.
  'acme::user:u_42': 'acme::user:u_42',
  'acme::user:uX42': 'defaults::*',
  // A queue's key only by a policy written for queues.
  'acme::tool-queue::emails': 'acme::tool-queue::*',
  'globex::tool-queue::emails': null,
  // The platform's keys never fall to the defaults.
  'platform::llm::anthropic::claude::api-call': 'platform::llm::*',
  'platform::tool::x': null,
};

describe.each([
  ['memory', () => new MemoryPolicyStore()],
  ['postgres', () => new PostgresPolicyStore(new PgUnitOfWork(testDb() as never))],
] as const)('the %s policy store', (_name, make: () => PolicyStore) => {
  let store: PolicyStore;

  beforeEach(async () => {
    await truncateAll();
    await seedTenant('acme');
    await seedTenant('globex');
    store = make();
    for (const spec of POLICIES) await store.put(spec);
  });
  afterAll(closeTestPool);

  test('picks the governing policy the take would', async () => {
    const governing = await store.governing(Object.keys(KEYS));
    const picked: Record<string, string | null> = {};
    for (const key of Object.keys(KEYS)) {
      const found = governing.get(key);
      picked[key] = found ? ((await store.byId(found.policyId))?.pattern ?? 'missing') : null;
    }
    expect(picked).toEqual(KEYS);
  });

  test("fills a key's horizon from its owner kind when the policy has none", async () => {
    const governing = await store.governing(['acme::llm::google::gemini::api-call', 'platform::llm::anthropic::claude::api-call']);
    expect(governing.get('acme::llm::google::gemini::api-call')?.policy.horizonMs).toBe(30_000);
    expect(governing.get('platform::llm::anthropic::claude::api-call')?.policy.horizonMs).toBe(2_000);
  });

  test('replace leaves an owner holding exactly what it is given, and remove takes a tenant\'s own only', async () => {
    await store.replace('acme', [rate('acme::llm::*', 99)]);
    expect((await store.list('acme')).map((policy) => [policy.pattern, policy.capacity])).toEqual([['acme::llm::*', 99]]);
    expect((await store.list('defaults')).length).toBe(3);
    expect(await store.remove('globex', 'acme::llm::*')).toBe(false);
    expect(await store.remove('acme', 'acme::llm::*')).toBe(true);
    expect(await store.list('acme')).toEqual([]);
  });
});

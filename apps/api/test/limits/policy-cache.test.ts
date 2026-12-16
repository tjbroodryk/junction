import { describe, expect, test } from 'bun:test';
import { MemoryEventBus } from '../../src/event-bus/infrastructure/memory/memory-event-bus.js';
import { POLICY_CACHE_TTL_MS, PolicyCache } from '../../src/limits/application/policy-cache.js';
import type { KeyPolicy } from '../../src/limits/domain/gcra.js';
import type { PolicyStore } from '../../src/limits/application/policy-store.js';

const policy = (capacity: number): KeyPolicy => ({ capacity, refillAmount: 1, refillPeriodMs: 1_000, returnsOnRelease: false, horizonMs: 0 });

function world() {
  const rows = new Map<string, KeyPolicy>();
  const reads: string[][] = [];
  let gate: Promise<void> | null = null;
  const policies = {
    governing: async (keys: readonly string[]) => {
      reads.push([...keys]);
      const snapshot = new Map(keys.flatMap((key) => (rows.has(key) ? [[key, { policyId: `rlp_${key}`, policy: rows.get(key)! }] as const] : [])));
      if (gate) await gate;
      return snapshot;
    },
  } as unknown as PolicyStore;
  const bus = new MemoryEventBus();
  const cache = new PolicyCache(policies, bus, bus);
  const changed = (owner: string) => cache.changed([owner]);
  const hold = () => {
    let release!: () => void;
    gate = new Promise((resolve) => (release = resolve));
    return () => {
      gate = null;
      release();
    };
  };
  return { rows, reads, cache, changed, hold, start: () => bus.start() };
}

describe('the policy cache', () => {
  test('reads only what it does not hold, a batch at a time, and holds unpoliced keys too', async () => {
    const { rows, reads, cache } = world();
    rows.set('ten_a::llm', policy(5));
    expect([...(await cache.lookup(['ten_a::llm', 'ten_a::free']))]).toEqual([['ten_a::llm', policy(5)]]);
    expect([...(await cache.lookup(['ten_a::llm', 'ten_a::free', 'ten_a::tool']))].map(([key]) => key)).toEqual(['ten_a::llm']);
    expect(reads).toEqual([['ten_a::llm', 'ten_a::free'], ['ten_a::tool']]);
  });

  test('reads again once a key has been held for the TTL', async () => {
    const { rows, reads, cache } = world();
    rows.set('ten_a::llm', policy(5));
    await cache.lookup(['ten_a::llm'], 0);
    rows.set('ten_a::llm', policy(9));
    expect((await cache.lookup(['ten_a::llm'], POLICY_CACHE_TTL_MS - 1)).get('ten_a::llm')).toEqual(policy(5));
    expect((await cache.lookup(['ten_a::llm'], POLICY_CACHE_TTL_MS)).get('ten_a::llm')).toEqual(policy(9));
    expect(reads).toHaveLength(2);
  });

  test("a tenant's change drops that tenant's keys only", async () => {
    const { rows, reads, cache, changed, start } = world();
    await start();
    rows.set('ten_a::llm', policy(5));
    rows.set('ten_b::llm', policy(5));
    await cache.lookup(['ten_a::llm', 'ten_b::llm']);
    rows.set('ten_a::llm', policy(1));
    await changed('ten_a');
    expect((await cache.lookup(['ten_a::llm', 'ten_b::llm'])).get('ten_a::llm')).toEqual(policy(1));
    expect(reads.at(-1)).toEqual(['ten_a::llm']);
  });

  test('a change to the platform or the defaults drops everything', async () => {
    for (const owner of ['platform', 'defaults']) {
      const { reads, cache, changed, start } = world();
      await start();
      await cache.lookup(['ten_a::llm', 'platform::llm']);
      await changed(owner);
      await cache.lookup(['ten_a::llm', 'platform::llm']);
      expect(reads).toEqual([
        ['ten_a::llm', 'platform::llm'],
        ['ten_a::llm', 'platform::llm'],
      ]);
    }
  });

  test('a read that a change lands during is answered but not held', async () => {
    const { rows, reads, cache, changed, hold, start } = world();
    await start();
    rows.set('ten_a::llm', policy(5));
    const release = hold();
    const reading = cache.lookup(['ten_a::llm']);
    rows.set('ten_a::llm', policy(1));
    await changed('ten_a');
    release();
    expect((await reading).get('ten_a::llm')).toEqual(policy(5));
    expect((await cache.lookup(['ten_a::llm'])).get('ten_a::llm')).toEqual(policy(1));
    expect(reads).toHaveLength(2);
  });
});

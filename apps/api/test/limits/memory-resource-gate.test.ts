import { FakeClock } from '../../src/kernel/fake-clock.js';
import { MemoryResourceGate } from '../../src/harness/infrastructure/memory/memory-resource-gate.js';
import type { PolicySpec } from '../../src/limits/domain/policy.js';
import { LEASE_MS, resourceGateContract } from './resource-gate-contract.js';

resourceGateContract('memory', async () => {
  const clock = new FakeClock();
  const policies: Record<string, Omit<PolicySpec, 'pattern'>> = {};
  let gate = new MemoryResourceGate(clock, policies, LEASE_MS);
  return {
    get gate() {
      return gate;
    },
    key: (name) => `ten_test0000000000000000::${name}`,
    policy: async (key, policy) => {
      policies[key] = policy;
    },
    wait: async (ms) => clock.advance(ms),
    now: () => clock.now().getTime(),
    reset: async () => {
      for (const key of Object.keys(policies)) delete policies[key];
      gate = new MemoryResourceGate(clock, policies, LEASE_MS);
    },
    close: async () => {},
  };
});

/**
 * A load or conformance scenario.
 *
 * Everything is optional with a default, so `{}` is a valid scenario and the
 * checked-in ones only say what makes them different.
 */
export interface Scenario {
  name?: string;
  /** Tenants provisioned fresh and torn down after. */
  tenants?: number;
  perTenant?: {
    policies?: Record<string, { capacity: number; refillPerSec: number }>;
    model?: string;
  };
  /**
   * Two tenants get tight policies and the rest get loose ones.
   *
   * Unequal on purpose. The question a multi-tenant load test exists to answer
   * is whether one tenant's saturation is visible to another — and a run where
   * every tenant is configured identically cannot answer it. A noisy-neighbour
   * regression shows up as tenant 7's p99 moving when only tenant 1's load
   * changed.
   */
  tightTenants?: number;
  /** Concurrent conversations, spread over the tenants. */
  users?: number;
  arrival?: { kind: 'ramp' | 'immediate'; to?: number; overSec?: number };
  conversation?: {
    turns?: number;
    toolCallsPerTurn?: number;
    toolLatencyMs?: number;
    promptTokens?: number;
  };
  durationSec?: number;
  seed?: number;
}

/**
 * A scenario with every default filled in.
 *
 * Spelled out rather than `Required<Scenario>`, because `Required` only strips
 * the *outer* optionality: `conversation` would become required while its own
 * fields stayed optional, and every read of `scenario.conversation.turns` would
 * still be `number | undefined`. Resolving a config is exactly the moment those
 * should stop being maybes.
 */
export interface ResolvedScenario {
  name: string;
  tenants: number;
  tightTenants: number;
  users: number;
  durationSec: number;
  seed: number;
  perTenant: Required<NonNullable<Scenario['perTenant']>>;
  arrival: Required<NonNullable<Scenario['arrival']>>;
  conversation: Required<NonNullable<Scenario['conversation']>>;
}

export function resolveScenario(scenario: Scenario): ResolvedScenario {
  return {
    name: scenario.name ?? 'default',
    tenants: scenario.tenants ?? 8,
    tightTenants: scenario.tightTenants ?? 2,
    users: scenario.users ?? 200,
    durationSec: scenario.durationSec ?? 300,
    seed: scenario.seed ?? 42,
    perTenant: {
      policies: scenario.perTenant?.policies ?? {},
      // Synthetic by default, and that is what makes a load run measure
      // junction rather than a provider's afternoon.
      model: scenario.perTenant?.model ?? 'synthetic-toolcaller',
    },
    arrival: {
      kind: scenario.arrival?.kind ?? 'ramp',
      to: scenario.arrival?.to ?? scenario.users ?? 200,
      overSec: scenario.arrival?.overSec ?? 60,
    },
    conversation: {
      turns: scenario.conversation?.turns ?? 6,
      toolCallsPerTurn: scenario.conversation?.toolCallsPerTurn ?? 2,
      toolLatencyMs: scenario.conversation?.toolLatencyMs ?? 120,
      promptTokens: scenario.conversation?.promptTokens ?? 2000,
    },
  };
}

/** The tight policy set: small buckets, so 429s are expected and provable. */
export const TIGHT_POLICIES: Record<string, { capacity: number; refillPerSec: number }> = {
  'llm::*::*::api-call': { capacity: 5, refillPerSec: 1 },
};

/** The loose set: high enough that a healthy run should never see a 429. */
export const LOOSE_POLICIES: Record<string, { capacity: number; refillPerSec: number }> = {
  'llm::*::*::api-call': { capacity: 5_000, refillPerSec: 500 },
};

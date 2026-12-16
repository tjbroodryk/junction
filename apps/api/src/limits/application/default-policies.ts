import type { PolicySpec } from '../domain/policy.js';

/**
 * Every tenant's limits when the deployment config sets none
 * (`platform.defaultPolicies`), written once under `defaults` rather
 * than copied to each tenant.
 *
 * The shape of this list is the whole argument for "no policy row means no
 * limit". The key space is open — a caller invents tool names and attaches
 * their own keys — so failing closed would mean a tenant denies itself service
 * with a typo, and a newly added model is unusable until six policy rows land
 * behind it.
 *
 * What actually needs protecting is spend. So the defaults cover the derived
 * `llm::` keys and one catch-all, conservatively, since a tenant on platform
 * credit spends the operator's money. A tenant on its own credentials gets more
 * room from a policy the operator writes for it, which wins over these.
 *
 * Note what is deliberately absent: any `tool::` default. A tool dispatch is
 * the caller's own work running on the caller's own machine, and rate-limiting
 * it by default would be junction throttling something it is not paying for.
 */
const MINUTE = 60_000;

export const BUILT_IN_DEFAULT_POLICIES: readonly PolicySpec[] = [
  { pattern: 'llm::*::*::api-call', capacity: 120, refillAmount: 2, refillPeriodMs: 1_000 },
  { pattern: 'llm::*::*::input-tokens', capacity: 2_000_000, refillAmount: 30_000, refillPeriodMs: MINUTE },
  { pattern: 'llm::*::*::output-tokens', capacity: 400_000, refillAmount: 8_000, refillPeriodMs: MINUTE },
  // The catch-all. Its only job is to be the least specific thing that
  // matches, so a key nobody wrote a policy for is still bounded.
  { pattern: '*', capacity: 10_000, refillAmount: 200, refillPeriodMs: 1_000 },
];

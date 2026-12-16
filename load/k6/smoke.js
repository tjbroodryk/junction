import { pluginNames, provisionTenant } from './lib.js';
import { agentLoop, approvalGate, chatRoundtrip, flakyProvider, mapEach, plainAnswer, subAgents, workflowFanout } from './scenarios.js';

/**
 * One of everything, once. Not a load test: a check that every shape of run
 * completes against a live deployment before anybody turns the dial up.
 *
 *   k6 run load/k6/smoke.js
 *   FALLBACK_PLUGIN=failover k6 run load/k6/smoke.js   # a fallback plugin the deployment defines
 */
const FALLBACK_PLUGIN = __ENV.FALLBACK_PLUGIN || '';
export const options = {
  vus: 1,
  iterations: 1,
  thresholds: {
    junction_runs_failed: ['count==0'],
    checks: ['rate==1'],
  },
};

export function setup() {
  const tenant = provisionTenant('k6-smoke');
  if (FALLBACK_PLUGIN && pluginNames(tenant.tenant).indexOf(FALLBACK_PLUGIN) === -1) {
    throw new Error(`the deployment defines no plugin named ${FALLBACK_PLUGIN}`);
  }
  return tenant;
}

export default function ({ tenant }) {
  plainAnswer(tenant);
  chatRoundtrip(tenant);
  agentLoop(tenant, 2);
  approvalGate(tenant);
  subAgents(tenant);
  workflowFanout(tenant, 3);
  mapEach(tenant, 3);
  flakyProvider(tenant, FALLBACK_PLUGIN ? [FALLBACK_PLUGIN] : []);
}

import { provisionTenant } from './lib.js';
import { agentLoop, approvalGate, chatRoundtrip, mapEach, plainAnswer, subAgents, workflowFanout } from './scenarios.js';

/**
 * The default load shape: a chat-like interactive stream next to a batch of
 * workflows, which is how production actually looks and where contention
 * shows up. Tune with `VUS`, `DURATION`, and the `SYNTHETIC_*` knobs in
 * `lib.js`.
 *
 *   k6 run load/k6/mixed.js
 *   VUS=50 DURATION=2m JUNCTION_URL=http://junction:3002 JUNCTION_API_KEY=… k6 run load/k6/mixed.js
 */
const VUS = Number(__ENV.VUS || 10);
const DURATION = __ENV.DURATION || '60s';

export const options = {
  scenarios: {
    chat: {
      executor: 'constant-vus',
      vus: Math.max(1, Math.round(VUS * 0.4)),
      duration: DURATION,
      exec: 'chat',
    },
    agents: {
      executor: 'constant-vus',
      vus: Math.max(1, Math.round(VUS * 0.3)),
      duration: DURATION,
      exec: 'agents',
    },
    batch: {
      executor: 'constant-arrival-rate',
      rate: Math.max(1, Math.round(VUS / 2)),
      timeUnit: '1s',
      duration: DURATION,
      preAllocatedVUs: VUS,
      maxVUs: VUS * 4,
      exec: 'batch',
    },
  },
  thresholds: {
    // Nothing a run asked for should go unresolved or fail: a failed run here
    // is a harness bug, not a provider's.
    junction_runs_failed: ['count==0'],
    checks: ['rate>0.99'],
    // Interactive work has to feel alive even while the batch is running.
    'junction_time_to_interrupt_ms{scenario:chat_roundtrip}': ['p(95)<2000'],
    'junction_resume_latency_ms{scenario:agent_loop}': ['p(95)<2000'],
    'junction_run_duration_ms{scenario:plain_answer}': ['p(95)<3000'],
    http_req_failed: ['rate<0.01'],
  },
};

export function setup() {
  return provisionTenant('k6-mixed');
}

export function chat({ tenant }) {
  chatRoundtrip(tenant);
}

export function agents({ tenant }) {
  if (__ITER % 3 === 0) subAgents(tenant);
  else if (__ITER % 3 === 1) approvalGate(tenant);
  else agentLoop(tenant);
}

export function batch({ tenant }) {
  if (__ITER % 3 === 0) workflowFanout(tenant);
  else if (__ITER % 3 === 1) mapEach(tenant);
  else plainAnswer(tenant);
}

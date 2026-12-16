import http from 'k6/http';
import { check } from 'k6';
import { BASE_URL, headers, provisionTenant } from './lib.js';
import { workflowFanout } from './scenarios.js';

/**
 * A warehouse-style batch: many workflows under one group key, then the group
 * is closed and must settle. This is where the "lots of things start and
 * nothing finishes" failure lives, and the settle check at the end is what
 * catches a lost wake the sweeper did not repair in time.
 *
 *   BATCH_SIZE=500 k6 run load/k6/soak-batch.js
 */
const BATCH_SIZE = Number(__ENV.BATCH_SIZE || 200);

export const options = {
  scenarios: {
    fill: {
      executor: 'shared-iterations',
      vus: Number(__ENV.VUS || 25),
      iterations: BATCH_SIZE,
      maxDuration: __ENV.MAX_DURATION || '10m',
    },
  },
  thresholds: {
    junction_runs_failed: ['count==0'],
    'junction_run_duration_ms{scenario:workflow_fanout}': ['p(95)<30000'],
  },
};

export function setup() {
  const tenant = provisionTenant('k6-batch');
  // Made here and handed to every VU: the init code runs once per VU, so a key made there differs per VU.
  const groupKey = `k6-batch-${Date.now()}`;
  http.post(`${BASE_URL}/v1/run-groups/${groupKey}/touch`, null, headers(tenant.tenant));
  return { tenant: tenant.tenant, groupKey };
}

export default function ({ tenant, groupKey }) {
  // Every run joins the group through its groupKey. Drive it to completion like
  // any other, so each is also a measured sample.
  workflowFanout(tenant, 3, groupKey);
}

export function teardown({ tenant, groupKey }) {
  const closed = http.post(`${BASE_URL}/v1/run-groups/${groupKey}/close`, null, headers(tenant));
  check(closed, { 'group closed': (r) => r.status === 201 });
  const summary = closed.json();
  check(summary, {
    'every run in the group is accounted for': (s) => s.total === BATCH_SIZE,
    'the group settled': (s) => s.settled === true,
    'nothing failed': (s) => s.failed === 0,
  });
  console.log(`group ${groupKey}: ${JSON.stringify(summary)}`);
}

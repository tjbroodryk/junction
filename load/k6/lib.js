import http from 'k6/http';
import { check, fail, sleep } from 'k6';
import { Counter, Trend } from 'k6/metrics';

/**
 * Shared plumbing for the k6 scenarios.
 *
 * Every scenario talks to the same four endpoints a customer would — start a
 * run, read its interrupts, resolve one, read the run — and every model call
 * goes to the synthetic provider, so a run reports throughput and latency of
 * junction rather than of a provider's afternoon. Set
 * `SYNTHETIC_TTFT_MS` / `SYNTHETIC_TPS` to shape the fake model.
 */
export const BASE_URL = (__ENV.JUNCTION_URL || 'http://localhost:3002').replace(/\/+$/, '');
/** The service key: every request carries it, and names its tenant in `Junction-Tenant`. */
export const API_KEY = __ENV.JUNCTION_API_KEY || 'ck_live_admin.0000000000000000000000000000000000000000000000000000000000000000';
export const MODEL = __ENV.MODEL || 'synthetic-fast';
export const POLL_MS = Number(__ENV.POLL_MS || 150);
export const RUN_TIMEOUT_MS = Number(__ENV.RUN_TIMEOUT_MS || 60000);

export const runDuration = new Trend('junction_run_duration_ms', true);
export const timeToInterrupt = new Trend('junction_time_to_interrupt_ms', true);
export const resumeLatency = new Trend('junction_resume_latency_ms', true);
export const pollsPerRun = new Trend('junction_polls_per_run');
export const runsCompleted = new Counter('junction_runs_completed');
export const runsFailed = new Counter('junction_runs_failed');
export const interruptsResolved = new Counter('junction_interrupts_resolved');

export function synthetic(overrides) {
  return Object.assign(
    {
      ttftMs: Number(__ENV.SYNTHETIC_TTFT_MS || 20),
      tokensPerSecond: Number(__ENV.SYNTHETIC_TPS || 2000),
      outputTokens: Number(__ENV.SYNTHETIC_OUTPUT_TOKENS || 64),
    },
    overrides || {},
  );
}

/**
 * A tenant for the test, once, handed to every VU: `JUNCTION_TENANT`, or a
 * new label on the platform's credentials. Naming it is what creates it.
 */
export function provisionTenant(name) {
  if (__ENV.JUNCTION_TENANT) return { tenant: __ENV.JUNCTION_TENANT };
  const tenant = `${name}-${Date.now()}`;
  const response = http.put(`${BASE_URL}/v1/tenants/${tenant}`, JSON.stringify({ keyMode: 'platform' }), {
    headers: { 'content-type': 'application/json', authorization: `Bearer ${API_KEY}` },
  });
  if (response.status !== 200) fail(`could not set up tenant ${tenant}: ${response.status} ${response.body}`);
  return { tenant };
}

export function headers(tenant) {
  return { headers: { 'content-type': 'application/json', authorization: `Bearer ${API_KEY}`, 'junction-tenant': tenant } };
}

export function startRun(tenant, body, tags) {
  const response = http.post(`${BASE_URL}/v1/runs`, JSON.stringify(body), Object.assign({ tags }, headers(tenant)));
  check(response, { 'run started': (r) => r.status === 201 }, tags);
  if (response.status !== 201) {
    runsFailed.add(1, tags);
    return null;
  }
  return response.json();
}

export function getRun(tenant, runId, tags) {
  return http.get(`${BASE_URL}/v1/runs/${runId}`, Object.assign({ tags }, headers(tenant))).json();
}

export function openInterrupts(tenant, runId, tags) {
  const response = http.get(`${BASE_URL}/v1/runs/${runId}/interrupts`, Object.assign({ tags }, headers(tenant)));
  return response.status === 200 ? response.json() : [];
}

export function resolveInterrupt(tenant, interruptId, resolution, tags) {
  const response = http.post(
    `${BASE_URL}/v1/interrupts/${interruptId}/resolve`,
    JSON.stringify({ resolution, resolvedBy: 'k6' }),
    Object.assign({ tags }, headers(tenant)),
  );
  check(response, { 'interrupt resolved': (r) => r.status === 200 }, tags);
  if (response.status === 200) interruptsResolved.add(1, tags);
  return response.status === 200;
}

/** The install's plugin names (`GET /v1/plugins`), or none when it defines none. */
export function pluginNames(tenant) {
  const response = http.get(`${BASE_URL}/v1/plugins`, headers(tenant));
  return response.status === 200 ? response.json().map((plugin) => plugin.name) : [];
}

const TERMINAL = ['completed', 'failed', 'cancelled'];

/**
 * Drives a run to the end, resolving what it asks for.
 *
 * `resolve(interrupt)` returns a resolution or null. Records how long the run
 * took, how long until its first interrupt, how quickly it resumed after a
 * resolve, and how many polls it cost — the four numbers that say whether the
 * harness feels alive under load.
 */
export function driveRun(tenant, body, resolve, tags) {
  const startedAt = Date.now();
  const run = startRun(tenant, body, tags);
  if (!run) return null;

  let polls = 0;
  let firstInterruptAt = null;
  let lastResolvedAt = null;
  let current = run;

  while (Date.now() - startedAt < RUN_TIMEOUT_MS) {
    polls += 1;
    current = getRun(tenant, run.id, tags);
    if (TERMINAL.indexOf(current.status) !== -1) break;

    if (current.status === 'waiting') {
      const open = openInterrupts(tenant, run.id, tags);
      if (open.length > 0 && firstInterruptAt === null) {
        firstInterruptAt = Date.now();
        timeToInterrupt.add(firstInterruptAt - startedAt, tags);
      }
      if (lastResolvedAt !== null && open.length === 0) {
        resumeLatency.add(Date.now() - lastResolvedAt, tags);
        lastResolvedAt = null;
      }
      let resolved = 0;
      for (const interrupt of open) {
        const resolution = resolve(interrupt);
        if (resolution && resolveInterrupt(tenant, interrupt.id, resolution, tags)) resolved += 1;
      }
      if (resolved > 0) lastResolvedAt = Date.now();
    }
    sleep(POLL_MS / 1000);
  }

  const total = Date.now() - startedAt;
  runDuration.add(total, tags);
  pollsPerRun.add(polls, tags);
  const ok = current.status === 'completed';
  check(current, { 'run completed': () => ok }, tags);
  if (ok) runsCompleted.add(1, tags);
  else runsFailed.add(1, tags);
  return current;
}

/** The standard caller tool, and the standard resolution of it. */
export const READ_FILE = {
  type: 'direct',
  name: 'read_file',
  description: 'Reads a file the caller has access to.',
  inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
};

export function resolveEverything(interrupt) {
  if (interrupt.kind === 'tool_call' && !interrupt.payload.awaitingApproval) {
    return { outcome: 'success', output: { ok: true, content: 'k6 was here' } };
  }
  if (interrupt.kind === 'approval') return { approved: true };
  if (interrupt.kind === 'human_input') return { value: { decision: 'yes' } };
  return null;
}

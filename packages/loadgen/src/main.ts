#!/usr/bin/env bun
import { LoadgenClient } from './client.js';
import { Phase, Recorder, regressions, type Summary } from './metrics.js';
import { LOOSE_POLICIES, TIGHT_POLICIES, resolveScenario, type Scenario } from './scenario.js';
import { QUEUE, loadTenant, toolWorker, workflowLoad } from './workflow-load.js';

const USAGE = `junction-loadgen <mode> [flags]

  verify       one conversation against fresh tenants, asserting invariants (the default)
  load         many conversations for --scenario's duration, per-tenant percentiles
  workflow     fan-out workflows against a rate limit (workflow-load.ts)
  provision    a new tenant for load runs on the platform's credentials, printed as JSON
  tool-worker  serve the load tests' tools on a tool queue, for every tenant

Common flags: --url (or JUNCTION_URL), --api-key (or JUNCTION_API_KEY), the
service key; --tenant-id (or JUNCTION_TENANT) to run as a tenant; --tool-queue, --out.
verify and load always use new tenants, the others unless given --tenant-id. Setting a
new tenant's key mode is refused (403) for one the deployment config lists.`;

/**
 * The harness. Five modes, one codebase: `verify` and `load` below, and
 * `workflow`, `provision` and `tool-worker` for load tests in a cluster.
 *
 * - `verify` — one conversation, a fixed scenario set, asserting *invariants*
 *   rather than timings. This is the acceptance gate, and it runs identically
 *   against a local `bun run dev` or a deployed URL because it needs nothing
 *   but the service key: its tenants are new labels, made by naming them.
 * - `load`   — many concurrent conversations, reporting per-tenant
 *   percentiles, and failing on a regression against a baseline file.
 *
 * Written in bun/TS rather than k6 or Artillery for one concrete reason: a
 * virtual user here is not a request, it is a **conversation** — open the SSE
 * stream, parse the UI message stream, find the tool calls, post their
 * outputs back, read on, repeat. That needs the AI SDK's own `readUIMessageStream` in the
 * loop, which also makes the harness a second, independent proof of the
 * wire-compatibility claim. A k6 script cannot do it without reimplementing
 * the parser.
 */

interface Options {
  mode: 'verify' | 'load';
  baseUrl: string;
  apiKey: string;
  metricsUrl: string;
  scenarioPath?: string;
  baselinePath?: string;
  outPath?: string;
  tolerance: number;
}

function parseArgs(argv: string[]): Options {
  const mode = argv[0] === 'load' ? 'load' : 'verify';
  const flags = flagsOf(argv);

  return {
    mode,
    baseUrl: baseUrlOf(flags),
    apiKey: apiKeyOf(flags),
    metricsUrl:
      flags.get('metrics-url') ?? process.env.JUNCTION_METRICS_URL ?? 'http://localhost:9465/metrics',
    ...(flags.get('scenario') ? { scenarioPath: flags.get('scenario') as string } : {}),
    ...(flags.get('baseline') ? { baselinePath: flags.get('baseline') as string } : {}),
    ...(flags.get('out') ? { outPath: flags.get('out') as string } : {}),
    tolerance: Number(flags.get('tolerance') ?? '0.2'),
  };
}

function flagsOf(argv: string[]): Map<string, string> {
  const flags = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token?.startsWith('--')) continue;
    const [name, inline] = token.slice(2).split('=');
    if (name) flags.set(name, inline ?? argv[++index] ?? '');
  }
  return flags;
}

const baseUrlOf = (flags: Map<string, string>) => (flags.get('url') ?? process.env.JUNCTION_URL ?? 'http://localhost:3002').replace(/\/+$/, '');
const apiKeyOf = (flags: Map<string, string>) => flags.get('api-key') ?? process.env.JUNCTION_API_KEY ?? '';
const tenantIdOf = (flags: Map<string, string>) => flags.get('tenant-id') ?? process.env.JUNCTION_TENANT;
const NO_KEY = 'No service key. Pass --api-key or set JUNCTION_API_KEY.';

/** `provision`: a new tenant for load runs, printed as JSON, for workers and runs to share. */
async function provisionMode(argv: string[]): Promise<number> {
  const flags = flagsOf(argv);
  const apiKey = apiKeyOf(flags);
  if (!apiKey) {
    console.error(NO_KEY);
    return 2;
  }
  console.log(JSON.stringify({ id: await loadTenant(new LoadgenClient(baseUrlOf(flags), apiKey)) }));
  return 0;
}

/**
 * `tool-worker`: serves the fan-out tools on a tool queue, as one of many
 * worker processes: every tenant's calls, or `--tenant-id`'s alone.
 */
async function toolWorkerMode(argv: string[]): Promise<number> {
  const flags = flagsOf(argv);
  const apiKey = apiKeyOf(flags);
  if (!apiKey) {
    console.error(NO_KEY);
    return 2;
  }
  const tenant = tenantIdOf(flags);
  const transport = flags.get('tool-transport') ?? 'pull';
  if (transport !== 'pull' && transport !== 'rabbitmq' && transport !== 'redis') {
    console.error(`--tool-transport is pull, rabbitmq or redis, not ${transport}`);
    return 2;
  }
  return toolWorker({
    baseUrl: baseUrlOf(flags),
    apiKey,
    ...(tenant ? { tenant } : {}),
    queue: flags.get('tool-queue') ?? QUEUE,
    concurrency: Number(flags.get('concurrency') ?? 64),
    toolLatencyMs: Number(flags.get('tool-latency-ms') ?? 0),
    // `--tool-suffix ,_b`: the default set and `_b`'s, one worker for both.
    suffixes: (flags.get('tool-suffix') ?? '').split(','),
    // `--tool-transport rabbitmq`: the deployment pushes calls through the broker at
    // RABBITMQ_URL (JUNCTION_TOOL_TRANSPORT=rabbitmq), every tenant's on the one
    // queue: run it without --tenant-id. `pull`, the default, leases from the API.
    rabbitmq: transport === 'rabbitmq' ? { url: process.env.RABBITMQ_URL ?? '', prefix: process.env.RABBITMQ_PREFIX } : undefined,
    // `--tool-transport redis`: the same through Redis at REDIS_URL.
    redis: transport === 'redis' ? { url: process.env.REDIS_URL ?? '', prefix: process.env.REDIS_PREFIX } : undefined,
  });
}

/**
 * `workflow`: many fan-out workflows at once through the SDK, against a rate
 * limit, checking the limit held and every run came out right. See
 * `workflow-load.ts`.
 */
async function workflowMode(argv: string[]): Promise<number> {
  const flags = flagsOf(argv);
  const apiKey = apiKeyOf(flags);
  if (!apiKey) {
    console.error(NO_KEY);
    return 2;
  }
  const number = (name: string, fallback: number) => Number(flags.get(name) ?? fallback);
  const databaseUrl = flags.get('database-url') ?? process.env.DATABASE_URL;
  const outPath = flags.get('out');
  const tenantId = tenantIdOf(flags);
  const toolQueue = flags.get('tool-queue');
  return workflowLoad({
    baseUrl: baseUrlOf(flags),
    apiKey,
    runs: number('runs', 30_000),
    fanout: number('fanout', 5),
    rate: number('rate', 100),
    capacity: number('capacity', 100),
    toolLatencyMs: number('tool-latency-ms', 0),
    connectConcurrency: number('connect-concurrency', 500),
    startBatch: number('start-batch', 100),
    workers: number('workers', 0),
    workerConcurrency: number('worker-concurrency', 32),
    ...(tenantId ? { tenantId } : {}),
    ...(toolQueue ? { toolQueue } : {}),
    ...(flags.get('tool-suffix') ? { toolSuffix: flags.get('tool-suffix') } : {}),
    ...(databaseUrl ? { databaseUrl } : {}),
    ...(outPath ? { outPath } : {}),
  });
}

async function main(): Promise<number> {
  if (process.argv[2] === 'workflow') return workflowMode(process.argv.slice(3));
  if (process.argv[2] === 'provision') return provisionMode(process.argv.slice(3));
  if (process.argv[2] === 'tool-worker') return toolWorkerMode(process.argv.slice(3));
  const first = process.argv[2];
  if (first === 'help' || first === '--help' || first === '-h') {
    console.log(USAGE);
    return 0;
  }
  if (first !== undefined && first !== 'verify' && first !== 'load' && !first.startsWith('--')) {
    console.error(`unknown mode "${first}"\n\n${USAGE}`);
    return 2;
  }
  const options = parseArgs(process.argv.slice(2));

  if (!options.apiKey) {
    console.error(
      `${NO_KEY}\n` +
        'It is the one credential there is, and everything the harness does is\n' +
        'reachable with it and nothing else — which is the point.',
    );
    return 2;
  }

  const scenario = resolveScenario(await loadScenario(options.scenarioPath));
  const install = new LoadgenClient(options.baseUrl, options.apiKey);
  const recorder = new Recorder();

  console.log(`junction ${options.mode} · ${options.baseUrl} · scenario "${scenario.name}"`);

  const before = await install.metrics(options.metricsUrl);

  // New labels every run, so two runs cannot contaminate each other's
  // percentiles or share a bucket.
  const tenants = await provision(install, scenario);
  console.log(`using ${tenants.length} new tenant(s)`);

  const failures: string[] = [];

  try {
    if (options.mode === 'verify') {
      failures.push(...(await checkAccess(install, tenants)));
      failures.push(...(await runConformance(tenants, scenario, recorder)));
    } else {
      await runLoad(tenants, scenario, recorder);
    }
  } finally {
    const after = await install.metrics(options.metricsUrl);
    const report = buildReport(scenario, recorder, { before, after });

    if (options.outPath) {
      await Bun.write(options.outPath, JSON.stringify(report, null, 2));
      console.log(`report → ${options.outPath}`);
    }

    printTable(recorder);

    if (options.baselinePath) {
      const baseline = (await Bun.file(options.baselinePath).json()) as {
        phases: Record<string, Summary | null>;
      };
      failures.push(...regressions(report.phases, baseline.phases, options.tolerance));
    }
  }

  if (failures.length > 0) {
    console.error(`\n${failures.length} failure(s):`);
    for (const failure of failures) console.error(`  ✗ ${failure}`);
    return 1;
  }

  console.log('\nall green');
  return 0;
}

interface ProvisionedTenantHandle {
  id: string;
  tight: boolean;
  client: LoadgenClient;
}

async function provision(
  install: LoadgenClient,
  scenario: ReturnType<typeof resolveScenario>,
): Promise<ProvisionedTenantHandle[]> {
  const handles: ProvisionedTenantHandle[] = [];
  const run = Date.now();

  for (let index = 0; index < scenario.tenants; index += 1) {
    const tight = index < scenario.tightTenants;
    const id = `loadgen-${scenario.name}-${run}-${index}`;
    await install.putTenant(id, { keyMode: 'platform' });

    // Unequal on purpose — see `tightTenants`.
    const policies = { ...(tight ? TIGHT_POLICIES : LOOSE_POLICIES), ...scenario.perTenant.policies };
    for (const [pattern, spec] of Object.entries(policies)) {
      await install.writePolicy(id, {
        pattern,
        capacity: spec.capacity,
        refillAmount: spec.refillPerSec,
        refillPeriodMs: 1000,
      });
    }

    handles.push({ id, tight, client: install.as(id) });
  }

  return handles;
}

/**
 * What the one key is checked against: no key or a wrong one is a 401, a
 * tenant's route without `Junction-Tenant` a 422, and the install's route
 * with one a 422.
 */
async function checkAccess(install: LoadgenClient, tenants: ProvisionedTenantHandle[]): Promise<string[]> {
  const failures: string[] = [];
  const expect = async (what: string, response: Promise<Response>, status: number) => {
    const got = (await response).status;
    if (got !== status) failures.push(`${what}: expected ${status}, got ${got}`);
  };
  const [tenant] = tenants;
  if (!tenant) return ['no tenants were provisioned'];

  await expect('a wrong key', tenant.client.raw('GET', '/v1/usage', { key: 'not-the-service-key' }), 401);
  await expect('no key', fetch(`${install.baseUrl}/v1/usage`), 401);
  await expect("a tenant's route without Junction-Tenant", install.raw('GET', '/v1/usage'), 422);
  await expect("the install's route with Junction-Tenant", tenant.client.raw('GET', '/v1/tenants'), 422);
  await expect("a tenant's route for its tenant", tenant.client.raw('GET', '/v1/usage'), 200);
  await expect("the install's route without one", install.raw('GET', `/v1/tenants/${tenant.id}`), 200);
  return failures;
}

/**
 * The invariants a load test can check that a unit test cannot.
 *
 * Each of these is an assertion here *and* the reason a corresponding
 * server-side invariant exists, so a failure names the thing that broke rather
 * than "the load test went red".
 */
async function runConformance(
  tenants: ProvisionedTenantHandle[],
  scenario: ReturnType<typeof resolveScenario>,
  recorder: Recorder,
): Promise<string[]> {
  const failures: string[] = [];
  const tenant = tenants.find((entry) => !entry.tight) ?? tenants[0];
  if (!tenant) return ['no tenants were provisioned'];

  const { runConversation } = await import('./conversation-runner.js');

  const outcome = await runConversation({
    client: tenant.client,
    tenantId: tenant.id,
    recorder,
    model: scenario.perTenant.model,
    turns: scenario.conversation.turns,
    toolLatencyMs: scenario.conversation.toolLatencyMs,
    promptTokens: scenario.conversation.promptTokens,
  });

  if (outcome.unterminatedStreams > 0) {
    failures.push(`${outcome.unterminatedStreams} stream(s) ended without a finish`);
  }
  if (outcome.outstandingAtEnd > 0) {
    failures.push(`conversation ended holding ${outcome.outstandingAtEnd} outstanding tool call(s)`);
  }
  if (outcome.unanswered) {
    failures.push('the run ended without the model answering');
  }
  if (outcome.requests !== scenario.conversation.turns) {
    failures.push(`expected ${scenario.conversation.turns} request(s), one per turn, and made ${outcome.requests}`);
  }

  return failures;
}

async function runLoad(
  tenants: ProvisionedTenantHandle[],
  scenario: ReturnType<typeof resolveScenario>,
  recorder: Recorder,
): Promise<void> {
  const { runConversation } = await import('./conversation-runner.js');
  const deadline = Date.now() + scenario.durationSec * 1000;

  // A ramp rather than a thundering herd: the interesting failure is a service
  // degrading under rising load, and starting 200 conversations in one tick
  // measures connection setup instead.
  const stagger = scenario.arrival.kind === 'ramp'
    ? (scenario.arrival.overSec * 1000) / Math.max(1, scenario.users)
    : 0;

  const users = Array.from({ length: scenario.users }, async (_unused, index) => {
    await sleep(stagger * index);
    const tenant = tenants[index % tenants.length];
    if (!tenant) return;

    while (Date.now() < deadline) {
      try {
        await runConversation({
          client: tenant.client,
          tenantId: tenant.id,
          recorder,
          model: scenario.perTenant.model,
          turns: scenario.conversation.turns,
          toolLatencyMs: scenario.conversation.toolLatencyMs,
          promptTokens: scenario.conversation.promptTokens,
        });
      } catch (error) {
        // A 429 on a tight tenant is the limiter working, not a failure — the
        // report asserts they land on the tight tenants and nowhere else.
        const message = error instanceof Error ? error.message : String(error);
        recorder.count(message.includes('429') ? 'throttled' : 'errors', tenant.id);
      }
    }
  });

  await Promise.all(users);
}

function buildReport(
  scenario: ReturnType<typeof resolveScenario>,
  recorder: Recorder,
  metrics: { before: string; after: string },
) {
  const phases: Record<string, Summary | null> = {};
  for (const phase of Object.values(Phase)) {
    phases[phase] = recorder.summary(phase);
    for (const tenant of recorder.tenants()) {
      phases[`${phase}|${tenant}`] = recorder.summary(phase, tenant);
    }
  }

  return {
    scenario: scenario.name,
    at: new Date().toISOString(),
    phases,
    counters: recorder.counters_(),
    // Scraped at both ends so client-observed latency sits beside
    // server-observed `junction_*` in one artefact. When the two disagree, the
    // gap is the queue.
    serverMetrics: { before: extract(metrics.before), after: extract(metrics.after) },
  };
}

/** Just the `junction_*` families, so a report is readable. */
function extract(scrape: string): Record<string, number> {
  const found: Record<string, number> = {};
  for (const line of scrape.split('\n')) {
    if (line.startsWith('#') || !line.startsWith('junction_')) continue;
    const [name, value] = line.split(/\s+/);
    if (name && value && Number.isFinite(Number(value))) found[name] = Number(value);
  }
  return found;
}

function printTable(recorder: Recorder): void {
  console.log('\nphase                 count      p50      p95      p99');
  for (const phase of Object.values(Phase)) {
    const summary = recorder.summary(phase);
    if (!summary) continue;
    console.log(
      `${phase.padEnd(20)} ${String(summary.count).padStart(6)} ` +
        `${summary.p50.toFixed(0).padStart(8)} ${summary.p95.toFixed(0).padStart(8)} ` +
        `${summary.p99.toFixed(0).padStart(8)}`,
    );
  }

  const counters = recorder.counters_();
  const interesting = Object.entries(counters).filter(([key]) => key.endsWith('|*'));
  if (interesting.length > 0) {
    console.log('\ncounters');
    for (const [key, value] of interesting) {
      console.log(`  ${key.replace('|*', '').padEnd(24)} ${value}`);
    }
  }
}

async function loadScenario(path: string | undefined): Promise<Scenario> {
  if (!path) return {};
  return (await Bun.file(path).json()) as Scenario;
}

function sleep(ms: number): Promise<void> {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

process.exit(await main());

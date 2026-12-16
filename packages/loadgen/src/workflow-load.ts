import { Junction, tools, workflow, type ToolSpec } from '@junction/sdk';
import { serveRabbitMq } from '@junction/sdk/rabbitmq';
import { serveRedis } from '@junction/sdk/redis';
import { SQL } from 'bun';
import { Redis } from 'ioredis';
import { writeFile } from 'node:fs/promises';
import { z } from 'zod';
import { LoadgenClient } from './client.js';

/**
 * A fan-out workflow, many at once, through the SDK as a customer would use it.
 *
 *   echo (a list of numbers) → map: add_random per number → sum → { items, total }
 *
 * Every tool is a direct tool the SDK resolves: `workflows.run` follows each
 * run over its own event stream and runs the handler for each call, so N
 * workflows in flight are N open streams. With `workers`, the runs send their
 * calls to a tool queue instead, and that many SDK workers lease and resolve
 * them (`docs/tool-workers.md`). Only `add_random` is rate limited,
 * so the job's floor is how long the bucket takes to hand out every call:
 *
 *   (runs × fan-out − capacity) ÷ rate
 *
 * Two things are checked, and the run fails on either:
 *
 * - The limit held. With `--database-url`, from the limiter's own record:
 *   every take on the `add_random` key, by the database's clock, and in no
 *   window of w seconds more than capacity + rate × w. Without it, from when
 *   calls reached this process, which adds hand-out jitter, so only a
 *   generous version of the same bound is checked.
 * - Every run came out right: exactly fan-out `add_random` calls resolved for
 *   it, and a total equal to the sum of what this process resolved them with.
 *   A call handed out twice, or a result lost, shows here.
 */

export interface WorkflowLoadOptions {
  baseUrl: string;
  /** The service key. */
  apiKey: string;
  runs: number;
  fanout: number;
  /** add_random calls per second. */
  rate: number;
  /** The bucket's size: how many calls go at once before the rate applies. */
  capacity: number;
  /** Simulated tool latency, per call. */
  toolLatencyMs: number;
  /**
   * Requests waiting on their response at once. Every run is started and
   * every stream opened together, but a machine refuses connections past its
   * listen backlog (128 on macOS), which would test the box, not the server.
   * A stream stops counting once it is open, so all of them stay open.
   */
  connectConcurrency: number;
  /**
   * Runs a start request carries when started as a group
   * (`POST /v1/runs/batch`): `connectConcurrency` runs in flight, this many
   * to a request. 1 starts each on its own.
   */
  startBatch: number;
  /**
   * Workers serving the runs' tool queue instead of the callers resolving:
   * each its own client leasing over HTTP. 0, the callers resolve them, or
   * workers elsewhere do when `toolQueue` is set.
   */
  workers: number;
  /** Calls each worker runs at once. */
  workerConcurrency: number;
  /**
   * The runs' tool queue (default `loadgen` when `workers` > 0). With no
   * workers here, workers elsewhere (`junction-loadgen tool-worker`) serve it,
   * and what a worker added is not seen here, so each run is checked against
   * itself: `fanout` items, and a total that is their sum.
   */
  toolQueue?: string;
  /** A tenant to run as, its workers serving it; a new one each run without. */
  tenantId?: string;
  /** Which set of tools (`toolNames`): another suffix is another set of rate-limit keys. */
  toolSuffix?: string;
  databaseUrl?: string;
  outPath?: string;
}

export const QUEUE = 'loadgen';

/** The test's three tool names with `suffix`: a second set has its own rate-limit keys. */
export function toolNames(suffix = '') {
  return { echo: `echo${suffix}`, addRandom: `add_random${suffix}`, sum: `sum${suffix}` };
}

/**
 * The three tools, for this process's runs or a worker's. `onAdd` hears each
 * `add_random` answer: the run it was for and what it added. `suffix` names a
 * separate set (`_b`: `echo_b`, `add_random_b`, `sum_b`).
 */
export function fanOutTools(hooks: {
  toolLatencyMs: number;
  suffix?: string;
  onStart?: () => void;
  onAdd?: (runId: string, added: number) => void;
}) {
  const names = toolNames(hooks.suffix);
  const delay = () =>
    hooks.toolLatencyMs > 0 ? Bun.sleep(hooks.toolLatencyMs) : Promise.resolve();
  const echo = tools.direct(names.echo, {
    input: z.object({ count: z.number() }),
    output: z.object({ numbers: z.array(z.number()) }),
    execute: async ({ count }) => {
      // A run's first step, in either mode: what "started" counts.
      hooks.onStart?.();
      await delay();
      return { numbers: Array.from({ length: count }, (_, index) => index + 1) };
    },
  });
  const addRandom = tools.direct(names.addRandom, {
    input: z.object({ value: z.number() }),
    output: z.object({ value: z.number() }),
    execute: async ({ value }, { interrupt }) => {
      await delay();
      const added = value + Math.round(Math.random() * 1000) / 10;
      hooks.onAdd?.(interrupt.runId, added);
      return { value: added };
    },
  });
  const sum = tools.direct(names.sum, {
    input: z.object({ values: z.array(z.number()) }),
    output: z.object({ total: z.number() }),
    execute: async ({ values }) => {
      await delay();
      return { total: values.reduce((total, value) => total + value, 0) };
    },
  });
  return { echo, addRandom, sum };
}

interface RunRecord {
  startedAt?: number;
  endedAt?: number;
  added: number[];
  failed?: string;
  output?: { items: number[]; total: number };
}

/**
 * A tenant for one load run: a new label, so runs do not share buckets, on
 * the platform's credentials. Nothing provisions it; this only sets its key
 * mode, and the first request naming it would have created it anyway.
 */
export async function loadTenant(install: LoadgenClient, prefix = 'loadgen-workflow'): Promise<string> {
  const id = `${prefix}-${Date.now()}`;
  await install.putTenant(id, { keyMode: 'platform' });
  return id;
}

/**
 * The limit under test, and the other two tools set wide open: the
 * deployment's catch-all `*` default would otherwise rate limit them too, and
 * muddy the measurement.
 */
async function writeLoadPolicies(
  install: LoadgenClient,
  tenantId: string,
  options: Pick<WorkflowLoadOptions, 'capacity' | 'rate' | 'toolSuffix'>,
): Promise<void> {
  const names = toolNames(options.toolSuffix);
  await install.writePolicy(tenantId, {
    pattern: `tool::${names.addRandom}::invocation`,
    capacity: options.capacity,
    refillAmount: options.rate,
    refillPeriodMs: 1000,
  });
  for (const name of [names.echo, names.sum]) {
    await install.writePolicy(tenantId, {
      pattern: `tool::${name}::invocation`,
      capacity: 1_000_000,
      refillAmount: 1_000_000,
      refillPeriodMs: 1000,
    });
  }
}

/**
 * Serves the fan-out tools on `queue` until the process is stopped: the
 * workers of a run whose callers are elsewhere. One set of tools per suffix.
 */
export async function toolWorker(options: {
  baseUrl: string;
  apiKey: string;
  /** One tenant's calls alone; every tenant's without. */
  tenant?: string;
  queue: string;
  concurrency: number;
  toolLatencyMs: number;
  suffixes: readonly string[];
  /** Calls pushed through RabbitMQ (`JUNCTION_TOOL_TRANSPORT=rabbitmq`), not leased from the API. */
  rabbitmq?: { url: string; prefix?: string };
  /** Calls pushed through Redis (`JUNCTION_TOOL_TRANSPORT=redis`). */
  redis?: { url: string; prefix?: string };
}): Promise<number> {
  const tools: ToolSpec<unknown, unknown>[] = [
    ...options.suffixes.flatMap((suffix) =>
      Object.values(fanOutTools({ toolLatencyMs: options.toolLatencyMs, suffix })) as ToolSpec<unknown, unknown>[],
    ),
  ];
  const service = new Junction({ apiKey: options.apiKey, baseUrl: options.baseUrl });
  const junction = options.tenant ? service.tenant(options.tenant) : service;
  const serving = {
    queue: options.queue,
    tools,
    concurrency: options.concurrency,
    name: `tool-worker-${process.env.HOSTNAME ?? process.pid}`,
  };
  // A broker worker takes every tenant's calls on the queue; a pull worker on a tenant takes that tenant's alone.
  const worker = options.rabbitmq
    ? serveRabbitMq(service, { ...serving, ...options.rabbitmq })
    : options.redis
      ? serveRedis(service, { ...serving, redis: new Redis(options.redis.url), prefix: options.redis.prefix })
      : junction.workers.serve(serving);
  const from = options.rabbitmq ? ' from RabbitMQ' : options.redis ? ' from Redis' : '';
  console.log(`serving tool queue "${options.queue}" × ${options.concurrency}${from}: ${tools.map((tool) => tool.definition.name).join(', ')}`);
  const stop = () => void worker.stop();
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  await worker.done;
  return 0;
}

export async function workflowLoad(options: WorkflowLoadOptions): Promise<number> {
  const install = new LoadgenClient(options.baseUrl, options.apiKey);
  const tenantId = options.tenantId ?? (await loadTenant(install));
  const tenant = install.as(tenantId);
  await writeLoadPolicies(install, tenantId, options);
  const junction = new Junction({
    apiKey: options.apiKey,
    baseUrl: options.baseUrl,
    fetch: connectingAtMost(options.connectConcurrency),
  }).tenant(tenantId);

  const records = new Map<string, RunRecord>();
  const record = (runId: string) => {
    let found = records.get(runId);
    if (!found) {
      found = { added: [] };
      records.set(runId, found);
    }
    return found;
  };
  const addArrivals: number[] = [];
  let started = 0;
  const { echo, addRandom, sum } = fanOutTools({
    toolLatencyMs: options.toolLatencyMs,
    suffix: options.toolSuffix,
    onStart: () => {
      started += 1;
    },
    onAdd: (runId, added) => {
      addArrivals.push(performance.now());
      record(runId).added.push(added);
    },
  });

  const fanOut = workflow(
    `fan-out-sum${options.toolSuffix ?? ''}`,
    { input: z.object({ count: z.number() }) },
    (w) => {
      const numbers = w.tool('echo', echo, { count: w.input.count });
      const each = w.map(
        'each',
        numbers.output.numbers,
        { as: 'n' },
        (m, n) => m.tool('add', addRandom, { value: n }).output.value,
      );
      const total = w.tool('sum', sum, { values: each.output });
      return { items: each.output, total: total.output.total };
    },
  );
  // The sum is a tool call here, not `$.sum(each.output)`, so the fan-in is a round trip like the rest.
  const problems = fanOut.validate();
  if (problems.length > 0)
    throw new Error(`the workflow does not validate: ${JSON.stringify(problems)}`);

  const lag = lagMonitor();
  const totalAdds = options.runs * options.fanout;
  const floorSec = Math.max(0, totalAdds - options.capacity) / options.rate;
  console.log(
    `tenant ${tenantId}: ${options.runs} runs × ${options.fanout} = ${totalAdds} ${toolNames(options.toolSuffix).addRandom} calls at ${options.rate}/s (burst ${options.capacity}); floor ${floorSec.toFixed(0)}s`,
  );
  const external = options.toolQueue !== undefined && options.workers === 0;
  const toolQueue = options.toolQueue ?? (options.workers > 0 ? QUEUE : undefined);
  const workers = Array.from({ length: toolQueue ? options.workers : 0 }, (_, index) =>
    new Junction({ apiKey: options.apiKey, baseUrl: options.baseUrl }).tenant(tenantId).workers.serve({
      queue: toolQueue as string,
      tools: [echo, addRandom, sum],
      concurrency: options.workerConcurrency,
      name: `loadgen-worker-${index + 1}`,
    }),
  );
  if (external) console.log(`tool calls go to queue "${toolQueue}", served by workers elsewhere`);
  else if (workers.length > 0)
    console.log(
      `${workers.length} workers × ${options.workerConcurrency} on tool queue "${toolQueue}"`,
    );

  const since = new Date();
  const t0 = performance.now();
  let finished = 0;
  let failed = 0;
  const progress = setInterval(() => {
    const now = performance.now();
    const recent = addArrivals.filter((at) => now - at <= 10_000).length / 10;
    // Workers elsewhere are not heard from here: only runs ending are.
    const calls = external
      ? ''
      : ` started ${started}/${options.runs} add_random ${addArrivals.length}/${totalAdds} (${recent.toFixed(0)}/s last 10s)`;
    console.log(
      `+${((now - t0) / 1000).toFixed(0)}s done ${finished}/${options.runs} failed ${failed}${calls} client lag p99 ${lag.p99().toFixed(0)}ms`,
    );
  }, 10_000);

  if (external && options.databaseUrl) {
    // Workers elsewhere and the database at hand: started as a run group and
    // watched as one, as a caller starting this many would, rather than a
    // request held open per run until it ends.
    const groupKey = `load-${Date.now()}${options.toolSuffix ?? ''}`;
    const group = await startAsGroup(tenant, options, groupKey, (indices) =>
      indices.length === 1
        ? junction.workflows.start(fanOut, { input: { count: options.fanout }, toolQueue, groupKey, idempotencyKey: `${groupKey}:${indices[0]}` })
        : junction.runs.startMany(fanOut, {
            runs: indices.map((index) => ({ input: { count: options.fanout }, idempotencyKey: `${groupKey}:${index}` })),
            toolQueue,
            groupKey,
          }),
    );
    await untilSettled(options.baseUrl, tenant, groupKey, options.runs, (summary) => {
      finished = summary.completed + summary.failed + summary.cancelled;
      failed = summary.failed + summary.cancelled + group.unstarted.length;
    });
    for (const [index, error] of group.unstarted) record(`unstarted_${index}`).failed = error;
    for (const run of await groupRuns(options.databaseUrl, tenantId, groupKey)) {
      const entry = record(run.id);
      // By the database's clock: only the difference is read.
      entry.startedAt = run.createdMs;
      entry.endedAt = run.endedMs;
      if (run.status !== 'completed') entry.failed = `run ${run.status}: ${run.error ?? ''}`;
      else entry.output = run.output as { items: number[]; total: number };
    }
  } else
    // All of them at once: the trigger is the point.
    await Promise.all(
      Array.from({ length: options.runs }, async () => {
        const startedAt = performance.now();
        try {
          const result = await junction.workflows.run(fanOut, {
            input: { count: options.fanout },
            // No `onEvent`: asking for every event would keep the full stream in worker mode.
            ...(toolQueue ? { toolQueue } : {}),
          });
          const entry = record(result.run.id);
          entry.startedAt = startedAt;
          entry.endedAt = performance.now();
          if (result.run.status !== 'completed')
            entry.failed = `run ${result.run.status}: ${result.run.error?.message ?? ''}`;
          else entry.output = result.output as { items: number[]; total: number };
          finished += 1;
          if (entry.failed) failed += 1;
        } catch (error) {
          failed += 1;
          finished += 1;
          record(`failed_${finished}`).failed = String(error);
        }
      }),
    );
  clearInterval(progress);
  const elapsedSec = (performance.now() - t0) / 1000;
  lag.stop();
  await Promise.all(workers.map((worker) => worker.stop()));

  // Correctness, run by run.
  const wrong: string[] = [];
  for (const [runId, entry] of records) {
    if (entry.failed) {
      wrong.push(`${runId}: ${entry.failed}`);
      continue;
    }
    if (!entry.output) continue;
    // What the workers added is known here only when they ran here.
    const added = external ? entry.output.items : entry.added;
    if (!external && entry.added.length !== options.fanout)
      wrong.push(
        `${runId}: ${entry.added.length} add_random calls answered, expected ${options.fanout}`,
      );
    const expected = added.reduce((total, value) => total + value, 0);
    if (Math.abs(entry.output.total - expected) > 1e-6)
      wrong.push(`${runId}: total ${entry.output.total}, expected ${expected}`);
    if (entry.output.items.length !== options.fanout)
      wrong.push(`${runId}: ${entry.output.items.length} items, expected ${options.fanout}`);
  }

  // The limit, from when the workers started the calls if we can read it, else from arrivals here.
  const takes = options.databaseUrl
    ? await startedAt(options.databaseUrl, tenantId, toolNames(options.toolSuffix).addRandom, since)
    : null;
  if (external && !takes)
    throw new Error(
      'With workers elsewhere the limit can only be checked from the database: pass --database-url.',
    );
  const limit = takes
    ? // A worker is handed a call when it may start, and starts it at once:
      // what is left is the hop to the worker and the workers' clocks, a
      // tenth of a second's worth at most.
      bucketCheck(takes, options, options.rate / 10)
    : bucketCheck(
        addArrivals.map((at) => (at - t0) / 1000),
        options,
        // Arrival here is after the hand-out and a network hop: allow a second's worth of bunching.
        options.rate,
      );

  const steadyWindow = takes ?? addArrivals.map((at) => (at - t0) / 1000);
  const report = {
    tenantId,
    runs: options.runs,
    fanout: options.fanout,
    addCalls: { expected: totalAdds, answered: addArrivals.length },
    rate: options.rate,
    capacity: options.capacity,
    elapsedSec: round(elapsedSec),
    floorSec: round(floorSec),
    efficiency: round(floorSec / elapsedSec),
    achievedRatePerSec: round(steadyRate(steadyWindow)),
    runDurationSec: percentiles(
      [...records.values()]
        .filter((entry) => entry.startedAt !== undefined && entry.endedAt !== undefined)
        .map((entry) => ((entry.endedAt ?? 0) - (entry.startedAt ?? 0)) / 1000),
    ),
    clientLagMs: { p50: round(lag.p50()), p99: round(lag.p99()), max: round(lag.max()) },
    limit: { source: takes ? 'worker start' : 'client arrival', ...limit },
    failures: wrong.length,
    sampleFailures: wrong.slice(0, 20),
  };

  console.log(JSON.stringify(report, null, 2));
  if (options.outPath) await writeFile(options.outPath, `${JSON.stringify(report, null, 2)}\n`);
  if (wrong.length > 0) console.error(`\n${wrong.length} runs came out wrong`);
  if (!limit.held)
    console.error(
      `\nthe limit did not hold: ${limit.worst.count} in ${limit.worst.windowSec}s from +${limit.worst.at}s, allowed ${limit.worst.allowed}`,
    );
  return wrong.length === 0 && limit.held ? 0 : 1;
}

/**
 * `fetch`, with at most `limit` requests waiting on their response at once.
 * A response counts until its headers arrive, so an event stream frees its
 * slot as soon as it is open.
 */
export function connectingAtMost(limit: number): typeof fetch {
  let active = 0;
  const waiting: (() => void)[] = [];
  const acquire = () => {
    if (active < limit) {
      active += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) =>
      waiting.push(() => {
        active += 1;
        resolve();
      }),
    );
  };
  const release = () => {
    active -= 1;
    waiting.shift()?.();
  };
  return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    // A run's long-poll wait answers when the run ends, so counted here it
    // would hold a slot for the run's whole life and queue the rest behind
    // it. The cap is for the burst of starts; waits come after, spread out.
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (/\/v1\/runs\/[^/]+\/wait/.test(url)) return fetch(input, init);
    await acquire();
    try {
      return await fetch(input, init);
    } finally {
      release();
    }
  }) as typeof fetch;
}

const START_ATTEMPTS = 6;

/**
 * Starts every run under `groupKey`, `startBatch` to a request and about
 * `connectConcurrency` in flight, and closes the group once they all have. A
 * start that fails is sent again: each run has an idempotency key, so one
 * that reached the API anyway is found, not started twice. What still fails
 * after `START_ATTEMPTS` is reported.
 */
async function startAsGroup(
  tenant: LoadgenClient,
  options: WorkflowLoadOptions,
  groupKey: string,
  start: (indices: number[]) => Promise<unknown>,
): Promise<{ unstarted: [number, string][] }> {
  const unstarted: [number, string][] = [];
  const startSome = async (indices: number[]) => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        await start(indices);
        return;
      } catch (error) {
        if (attempt >= START_ATTEMPTS) {
          for (const index of indices) unstarted.push([index, String(error)]);
          return;
        }
        await Bun.sleep(Math.min(250 * 2 ** attempt, 5_000));
      }
    }
  };
  const batch = Math.max(1, options.startBatch);
  // A fixed pool taking the next batch, not a promise per run: a million
  // queued behind the fetch cap wedged the process (its queue shifts are O(n)).
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(Math.ceil(options.connectConcurrency / batch), Math.ceil(options.runs / batch))) }, async () => {
      while (next < options.runs) {
        const from = next;
        next = Math.min(options.runs, next + batch);
        await startSome(Array.from({ length: next - from }, (_, offset) => from + offset));
      }
    }),
  );
  await groupRequest(options.baseUrl, tenant, groupKey, 'POST', '/close');
  console.log(
    `run group ${groupKey}: ${options.runs - unstarted.length} started, ${unstarted.length} could not be, closed`,
  );
  return { unstarted };
}

interface GroupSummary {
  total: number;
  completed: number;
  failed: number;
  cancelled: number;
  active: number;
  settled: boolean;
}

/**
 * Polls the group's summary until it has settled: closed, and nothing in it
 * still going. A summary counts the group's runs, which at a million runs
 * costs the database seconds, so a big group is asked twice a minute: the
 * test should not be what loads it.
 */
async function untilSettled(
  baseUrl: string,
  tenant: LoadgenClient,
  groupKey: string,
  runs: number,
  seen: (summary: GroupSummary) => void,
): Promise<GroupSummary> {
  const everyMs = runs > 20_000 ? 30_000 : 2_000;
  for (;;) {
    const summary = (await groupRequest(baseUrl, tenant, groupKey, 'GET', '')) as GroupSummary;
    seen(summary);
    if (summary.settled) return summary;
    await Bun.sleep(everyMs);
  }
}

async function groupRequest(
  baseUrl: string,
  tenant: LoadgenClient,
  groupKey: string,
  method: string,
  path: string,
): Promise<unknown> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const response = await fetch(
        `${baseUrl.replace(/\/$/, '')}/v1/run-groups/${encodeURIComponent(groupKey)}${path}`,
        {
          method,
          headers: tenant.auth(),
        },
      );
      if (!response.ok)
        throw new Error(
          `${method} run-groups/${groupKey}${path}: ${response.status} ${await response.text()}`,
        );
      return await response.json();
    } catch (error) {
      if (attempt >= START_ATTEMPTS) throw error;
      await Bun.sleep(1_000);
    }
  }
}

/** The group's runs as they ended, from the database: what each produced, and when it was created and ended. */
async function groupRuns(
  databaseUrl: string,
  tenantId: string,
  groupKey: string,
): Promise<
  {
    id: string;
    status: string;
    output: unknown;
    error: string | null;
    createdMs: number;
    endedMs: number;
  }[]
> {
  const db = new SQL(databaseUrl);
  try {
    const rows: {
      id: string;
      status: string;
      output: unknown;
      error: string | null;
      created_ms: string;
      ended_ms: string | null;
    }[] = await db`
      SELECT id, status, output, error ->> 'message' AS error,
             (extract(epoch FROM created_at) * 1000)::text AS created_ms, (extract(epoch FROM ended_at) * 1000)::text AS ended_ms
      FROM run WHERE tenant_id = ${tenantId} AND group_key = ${groupKey} AND parent_run_id IS NULL
    `;
    return rows.map((row) => ({
      id: row.id,
      status: row.status,
      output: typeof row.output === 'string' ? JSON.parse(row.output) : row.output,
      error: row.error,
      createdMs: Number(row.created_ms),
      endedMs: Number(row.ended_ms ?? row.created_ms),
    }));
  } finally {
    await db.close();
  }
}

/**
 * When each of this run's calls to the rate-limited tool was started by a
 * worker, seconds since the first: the `startedAt` its answer carries, which
 * is the moment the limit is for. A call answered without one (an older
 * worker) counts from when it was opened. Since `since`: a reused tenant has
 * earlier runs' too.
 */
async function startedAt(
  databaseUrl: string,
  tenantId: string,
  tool: string,
  since: Date,
): Promise<number[]> {
  const db = new SQL(databaseUrl);
  try {
    const rows: { at: string }[] = await db`
      SELECT extract(epoch FROM COALESCE((resolution ->> 'startedAt')::timestamptz, created_at))::text AS at FROM interrupt
      WHERE tenant_id = ${tenantId} AND kind = 'tool_call' AND payload ->> 'toolName' = ${tool}
        AND created_at >= ${since.toISOString()}::timestamptz
      ORDER BY 1
    `;
    const seconds = rows.map((row) => Number(row.at));
    const first = seconds[0] ?? 0;
    return seconds.map((at) => at - first);
  } finally {
    await db.close();
  }
}

/**
 * The token bucket's promise: in any window of w seconds, at most capacity +
 * rate × w takes (+ slack). Checked for windows of 1, 5 and 30 seconds by a
 * sweep over the sorted times.
 */
function bucketCheck(
  times: number[],
  options: Pick<WorkflowLoadOptions, 'rate' | 'capacity'>,
  slack: number,
) {
  const sorted = [...times].sort((a, b) => a - b);
  let worst = { windowSec: 0, at: 0, count: 0, allowed: 0, ratio: 0 };
  for (const windowSec of [1, 5, 30]) {
    const allowed = options.capacity + options.rate * windowSec + slack;
    let start = 0;
    for (let end = 0; end < sorted.length; end += 1) {
      while ((sorted[end] ?? 0) - (sorted[start] ?? 0) >= windowSec) start += 1;
      const count = end - start + 1;
      if (count / allowed > worst.ratio)
        worst = {
          windowSec,
          at: round(sorted[start] ?? 0),
          count,
          allowed,
          ratio: round(count / allowed),
        };
    }
  }
  const busiestSecond = Math.max(0, ...countsPerSecond(sorted));
  return { held: worst.ratio <= 1, busiestSecond, worst };
}

/** The rate once the burst is spent and before the tail: the middle 80% of calls over their span. */
function steadyRate(times: number[]): number {
  const sorted = [...times].sort((a, b) => a - b);
  if (sorted.length < 10) return 0;
  const from = sorted[Math.floor(sorted.length * 0.1)] ?? 0;
  const to = sorted[Math.floor(sorted.length * 0.9)] ?? 0;
  return to > from
    ? (Math.floor(sorted.length * 0.9) - Math.floor(sorted.length * 0.1)) / (to - from)
    : 0;
}

function countsPerSecond(sorted: number[]): number[] {
  const counts = new Map<number, number>();
  for (const at of sorted) counts.set(Math.floor(at), (counts.get(Math.floor(at)) ?? 0) + 1);
  return [...counts.values()];
}

export function percentiles(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q: number) =>
    round(sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0);
  return { p50: at(0.5), p90: at(0.9), p99: at(0.99), max: round(sorted.at(-1) ?? 0) };
}

/** How late a 100ms timer fires: this process's own event loop, so a slow result can be told from a busy client. */
export function lagMonitor() {
  const samples: number[] = [];
  let expected = performance.now() + 100;
  const timer = setInterval(() => {
    const now = performance.now();
    samples.push(Math.max(0, now - expected));
    expected = now + 100;
  }, 100);
  const quantile = (q: number) => {
    const sorted = [...samples].sort((a, b) => a - b);
    return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0;
  };
  return {
    stop: () => clearInterval(timer),
    p50: () => quantile(0.5),
    p99: () => quantile(0.99),
    max: () => Math.max(0, ...samples),
  };
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}

import type { LeaseToolCallsBody, LeaseToolCallsResult, RenewToolCallResult, ResolveInterruptResult, ToolWork, ToolWorkBatch } from '@junction/shared/v1';
import { ToolError, handlersOf, type ToolHandler, type ToolSpec } from './tools.js';

/** What a worker needs of the API: `Junction` for every tenant's calls, or a tenant client's `workers` for its own. */
export interface WorkerClient {
  readonly toolCalls: {
    lease(body: LeaseToolCallsBody, signal?: AbortSignal): Promise<LeaseToolCallsResult>;
    renew(interruptId: string, leaseMs: number, tenantId: string): Promise<RenewToolCallResult>;
  };
  readonly interrupts: {
    resolve(id: string, resolution: Record<string, unknown>, resolvedBy: string | undefined, tenantId: string, handout?: number): Promise<ResolveInterruptResult>;
  };
}

/** What every `serve*` takes. `workers.serve` adds `PullWorkerOptions`; `serveRabbitMq` and `serveRedis` their broker. */
export interface WorkerOptions {
  /**
   * The tool queue, or queues, to serve. Runs send calls there with
   * `toolQueue`, or a tool with its own `queue`. Several are served as one,
   * within one `concurrency`.
   */
  queue: string | readonly string[];
  /** The tools this worker runs: their `execute` handlers, sub-agents' included. */
  tools: readonly ToolSpec<unknown, unknown>[];
  /** Calls at once. Default 8. */
  concurrency?: number;
  /**
   * How long a call is this worker's before it goes to another. Renewed at
   * half-time while its handler runs, so only a worker that has stopped
   * responding loses one. Default 60 000.
   */
  leaseMs?: number;
  /** Stops the worker, as `stop()` does. */
  signal?: AbortSignal;
  /** A lease or a resolve that failed. The worker carries on; by default the error is logged. */
  onError?: (error: unknown) => void;
  /** How the worker signs its resolutions (`resolvedBy`). Default `worker`. */
  name?: string;
  /**
   * How long a result that cannot be sent (the API down, a pod gone) is
   * tried again, the call's lease kept meanwhile, before the worker gives up
   * on it and the call goes out again. Its tool is never run again to resolve
   * it. Default 900 000, the longest a lease can be.
   */
  resolveRetryMs?: number;
}

/** `workers.serve`: the lease it asks the API for. */
export interface PullWorkerOptions extends WorkerOptions {
  /**
   * Which call goes first. `priority`, the default: the highest run priority
   * across the queues, oldest first among equals. `listed`: the queues in
   * the order given, each drained before the next is touched.
   */
  order?: 'priority' | 'listed';
  /**
   * How long one lease waits for calls when there are none. A stopping
   * worker lets the lease in hand finish, and runs what it brings, so this is
   * also the most `stop()` waits for it. Default 10 000.
   */
  leaseWaitMs?: number;
}

/** `workers.lambdaHandler`: no queue, concurrency or stopping, as each invoke brings its own calls. */
export type LambdaHandlerOptions = Pick<WorkerOptions, 'tools' | 'leaseMs' | 'name' | 'resolveRetryMs'>;

/** A running worker. */
export interface ToolWorker {
  /** Takes no more calls, and settles once those in hand are resolved. */
  stop(): Promise<void>;
  /** Resolves when the worker has stopped. */
  readonly done: Promise<void>;
}

export const DEFAULT_CONCURRENCY = 8;
export const DEFAULT_LEASE_MS = 60_000;
const LEASE_WAIT_MS = 10_000;
const BACKOFF_MS = [500, 1_000, 2_000, 5_000];
const RESOLVE_RETRY_MS = 15 * 60_000;
/** Between tries at a resolve: soon at first, as a pod gone is a moment's trouble, then less often. */
const RESOLVE_BACKOFF_MS = [100, 250, 500, 1_000, 2_000, 5_000];

/**
 * Serves a queue by leasing from the API: `POST /v1/tool-calls/lease`,
 * which waits for calls when there are none. Works whatever the deployment
 * delivers with, and needs nothing but the service key. A client with no
 * `tenant` serves every tenant's calls on the queues; one with a tenant, its own.
 */
export function servePull(client: WorkerClient, options: PullWorkerOptions): ToolWorker {
  const handlers = handlersOf(options.tools);
  const concurrency = Math.max(1, options.concurrency ?? DEFAULT_CONCURRENCY);
  const leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
  const stopping = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, stopping.signal]) : stopping.signal;
  const inFlight = new Set<Promise<void>>();
  const queues = queuesOf(options.queue);
  const report = options.onError ?? ((error: unknown) => console.warn(`junction worker on ${queues.join(', ')}:`, error));

  const loop = async () => {
    for (let failures = 0; !signal.aborted; ) {
      if (inFlight.size >= concurrency) {
        await Promise.race(inFlight);
        continue;
      }
      let calls: ToolWork[];
      try {
        // Not aborted on stop: a server cannot always tell a lease was hung
        // up on, and would hand it calls nobody runs until their lease lapses.
        // What it brings is run before the worker stops.
        ({ calls } = await client.toolCalls.lease({
          queues,
          ...(options.order ? { order: options.order } : {}),
          tools: [...handlers.keys()],
          max: concurrency - inFlight.size,
          leaseMs,
          waitMs: options.leaseWaitMs ?? LEASE_WAIT_MS,
        }));
        failures = 0;
      } catch (error) {
        if (signal.aborted) break;
        report(error);
        await sleep(BACKOFF_MS[Math.min(failures++, BACKOFF_MS.length - 1)] ?? 5_000, signal);
        continue;
      }
      for (const work of calls) {
        // Stopping lets it finish: its handler's signal aborts only if the call is taken away.
        const running: Promise<void> = runWork(client, work, handlers, { leaseMs, name: options.name, resolveRetryMs: options.resolveRetryMs })
          .catch(report)
          .finally(() => inFlight.delete(running));
        inFlight.add(running);
      }
    }
    await Promise.all(inFlight);
  };

  const done = loop();
  return {
    done,
    stop: async () => {
      stopping.abort();
      await done;
    },
  };
}

/**
 * A Lambda function's handler for the `lambda` tool transport: runs every
 * call in the invoke and resolves each through the API. A result that cannot
 * be sent is tried again for `resolveRetryMs` (keep it inside the function's
 * timeout); if one still could not be, it throws, so Lambda retries the
 * invoke, and calls already resolved are then sent again and not applied.
 */
export function lambdaHandler(client: WorkerClient, options: LambdaHandlerOptions): (event: ToolWorkBatch) => Promise<void> {
  const handlers = handlersOf(options.tools);
  return async (event) => {
    if (event?.kind !== 'junction.tool_calls') throw new Error('Not a junction tool call batch.');
    const results = await Promise.allSettled(
      event.calls.map((work) =>
        runWork(client, work, handlers, { leaseMs: options.leaseMs ?? DEFAULT_LEASE_MS, name: options.name ?? 'lambda', resolveRetryMs: options.resolveRetryMs }),
      ),
    );
    const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failed) throw failed.reason;
  };
}

/**
 * Runs one handed-out call and resolves it: the result, or the error with any
 * retry and usage it asked for. Keeps the call while the handler runs and
 * while its result is being sent; if it is taken away (resolved elsewhere,
 * cancelled, handed out again) while the handler runs, the handler's signal
 * aborts and nothing is resolved.
 *
 * The handler runs once. A result that cannot be sent is sent again, never
 * the work done again: see `resolve`. Settles once the result is in, or
 * the call turned out closed already; rejects only when the result still
 * could not be sent after `resolveRetryMs`, or was refused for what it says.
 */
export async function runWork(
  client: WorkerClient,
  work: ToolWork,
  handlers: Map<string, ToolHandler<unknown, unknown>>,
  options: { leaseMs: number; name?: string; signal?: AbortSignal; resolveRetryMs?: number },
): Promise<void> {
  // Named on the result and renewals, so a worker serving every tenant resolves each call as its tenant's.
  const { interrupt, tenantId } = work;
  const toolName = String(interrupt.payload.toolName);
  const handler = handlers.get(toolName);
  const by = options.name ?? 'worker';

  const lost = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, lost.signal]) : lost.signal;
  const renewal = setInterval(() => {
    client.toolCalls
      .renew(interrupt.id, options.leaseMs, tenantId)
      .then(({ held }) => {
        if (!held) lost.abort();
      })
      .catch(() => {
        // Tried again at the next half-lease; the lease itself has the rest of its time.
      });
  }, Math.max(1_000, options.leaseMs / 2));

  try {
    let resolution: Record<string, unknown>;
    if (!handler) {
      resolution = { outcome: 'error', errorText: `No handler for "${toolName}" on the worker serving queue "${work.queue}".` };
    } else {
      // When the work actually began, sent with the result: a call is handed
      // out when it may start, and this is what shows the rate held where the
      // tool does its work.
      const startedAt = new Date().toISOString();
      try {
        resolution = { outcome: 'success', output: (await handler(interrupt.payload.input, { interrupt, signal })) ?? null, startedAt };
      } catch (error) {
        resolution = {
          startedAt,
          outcome: 'error',
          errorText: error instanceof Error ? error.message : String(error),
          ...(error instanceof ToolError && error.options.retry ? { retry: error.options.retry } : {}),
          ...(error instanceof ToolError && error.options.usage ? { usage: error.options.usage } : {}),
        };
      }
      if (lost.signal.aborted) return;
    }
    await resolve(client, work, resolution, by, options.resolveRetryMs ?? RESOLVE_RETRY_MS);
  } finally {
    clearInterval(renewal);
  }
}

/**
 * Sends a call's result until it is in, or is known not to be needed: tried
 * again, with the same hand-out, whenever the request got no response of its
 * own (a pod gone mid-request, the network) or the API could not take it then
 * (5xx, 408, 429). A result that landed with its response lost is then told
 * `replayed`, not applied twice. A call found closed (404, or 409: resolved or
 * waiting on a retry already) needs nothing more. Any other refusal is about
 * the result itself, and is thrown, as is one still not sent after `retryMs`.
 */
async function resolve(client: WorkerClient, work: ToolWork, resolution: Record<string, unknown>, by: string, retryMs: number): Promise<void> {
  const until = Date.now() + retryMs;
  for (let attempt = 0; ; attempt += 1) {
    try {
      await client.interrupts.resolve(work.interrupt.id, resolution, by, work.tenantId, work.handout);
      return;
    } catch (error) {
      const status = (error as { status?: unknown } | null)?.status;
      if (status === 404 || status === 409) return;
      const transient = typeof status !== 'number' || status >= 500 || status === 408 || status === 429;
      if (!transient || Date.now() >= until) throw error;
      // Not cut short by the worker stopping: a stopping worker still owes the result.
      const wait = Math.min(RESOLVE_BACKOFF_MS[Math.min(attempt, RESOLVE_BACKOFF_MS.length - 1)] ?? 5_000, Math.max(0, until - Date.now()));
      await new Promise((done) => setTimeout(done, wait));
    }
  }
}

export function queuesOf(queue: string | readonly string[]): string[] {
  const queues = [...new Set(typeof queue === 'string' ? [queue] : queue)];
  if (queues.length === 0) throw new Error('A worker serves at least one queue.');
  return queues;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

import { hostname } from 'node:os';
import { Cluster, type Redis } from 'ioredis';
import type { ToolWork } from '@junction/shared/v1';
import { handlersOf } from './tools.js';
import { DEFAULT_CONCURRENCY, DEFAULT_LEASE_MS, queuesOf, runWork, type ToolWorker, type WorkerClient, type WorkerOptions } from './workers.js';

export interface RedisWorkerOptions extends WorkerOptions {
  /**
   * A client on the Redis the install's `redis` tool sender writes to: a
   * `Redis`, or a `Cluster` when the install has `REDIS_CLUSTER=on`. Yours to
   * close; the worker reads on a `duplicate()` of it, which it closes itself.
   */
  redis: Redis | Cluster;
  /** The install's `REDIS_PREFIX`. Default `junction`. */
  prefix?: string;
  /**
   * How long a call this worker took may go unrenewed before another worker
   * takes it. A live worker renews its own well inside this; one that died
   * stops. Default 60 000.
   */
  claimIdleMs?: number;
}

/** The API's `TOOL_WORKER_GROUP`. */
const GROUP = 'workers';
const BLOCK_MS = 2_000;

/**
 * Serves queues on a deployment that delivers through Redis: reads each
 * `<prefix>:{tools}:<queue>` stream through the workers' consumer group, every
 * tenant's calls on it, and resolves each through the API as its tenant's,
 * so the client has no `tenant` of its own. Acks and deletes a call once the result is in. Calls a worker that
 * died was holding go to another once they go `claimIdleMs` unrenewed. Once
 * a call's tool has run it is never put back: its result is sent again until
 * it is in (`runWork`), and one that still cannot be is reported and the
 * call left to its lease.
 */
export function serveRedis(client: WorkerClient, options: RedisWorkerOptions): ToolWorker {
  const handlers = handlersOf(options.tools);
  const prefix = options.prefix ?? 'junction';
  const concurrency = Math.max(1, options.concurrency ?? DEFAULT_CONCURRENCY);
  const leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
  const claimIdleMs = options.claimIdleMs ?? 60_000;
  const queues = queuesOf(options.queue);
  // One hash tag for every queue, so a cluster serves one read across them all.
  const streams = queues.map((queue) => `${prefix}:{tools}:${queue}`);
  const consumer = `${hostname()}-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
  const report = options.onError ?? ((error: unknown) => console.warn(`junction worker on ${queues.join(', ')}:`, error));
  const stopping = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, stopping.signal]) : stopping.signal;
  const inFlight = new Set<Promise<void>>();
  /** Taken and not yet acked, by stream, for renewal. */
  const held = new Map<string, Set<string>>();
  let slotFreed: (() => void) | null = null;

  const writer = options.redis;
  // Blocking reads hold their connection.
  const reader = writer instanceof Cluster ? writer.duplicate() : writer.duplicate();
  reader.on('error', report);

  // The same groups the sender makes, so a worker can start first.
  const ensureGroups = async () => {
    for (const stream of streams) {
      await writer.xgroup('CREATE', stream, GROUP, '0', 'MKSTREAM').catch((error: unknown) => {
        if (!String(error).includes('BUSYGROUP')) throw error;
      });
    }
  };

  const ack = async (stream: string, id: string) => {
    try {
      await writer.multi().xack(stream, GROUP, id).xdel(stream, id).exec();
    } catch (error) {
      report(error);
    }
    const ids = held.get(stream);
    ids?.delete(id);
    if (ids?.size === 0) held.delete(stream);
  };

  const take = (stream: string, id: string, fields: string[]) => {
    const ids = held.get(stream) ?? new Set<string>();
    held.set(stream, ids);
    ids.add(id);
    const running: Promise<void> = (async () => {
      let work: ToolWork;
      try {
        work = JSON.parse(fieldOf(fields, 'w')) as ToolWork;
      } catch (error) {
        report(error);
        await ack(stream, id);
        return;
      }
      try {
        await runWork(client, work, handlers, { leaseMs, name: options.name, resolveRetryMs: options.resolveRetryMs });
      } catch (error) {
        report(error);
      }
      // Acked either way: put back, the tool would run again for a result
      // that may yet land or was refused for what it says.
      await ack(stream, id);
    })().finally(() => {
      inFlight.delete(running);
      slotFreed?.();
    });
    inFlight.add(running);
  };

  const renew = async () => {
    for (const [stream, ids] of held) {
      if (ids.size > 0) await writer.call('XCLAIM', stream, GROUP, consumer, 0, ...ids, 'JUSTID').catch(report);
    }
  };

  const reclaim = async () => {
    if (signal.aborted) return;
    for (const stream of streams) {
      const free = concurrency - inFlight.size;
      if (free <= 0) return;
      try {
        const reply = (await writer.call('XAUTOCLAIM', stream, GROUP, consumer, claimIdleMs, '0-0', 'COUNT', free)) as [string, [string, string[] | null][]];
        for (const [id, fields] of reply[1] ?? []) if (fields) take(stream, id, fields);
      } catch (error) {
        report(error);
      }
    }
  };

  const serve = async () => {
    await ensureGroups().catch(report);
    const timers = [
      setInterval(() => void renew(), Math.max(100, Math.floor(claimIdleMs / 3))),
      setInterval(() => void reclaim(), Math.max(100, Math.floor(claimIdleMs / 2))),
    ];
    try {
      while (!signal.aborted) {
        if (concurrency - inFlight.size <= 0) {
          await new Promise<void>((resolve) => {
            slotFreed = resolve;
            signal.addEventListener('abort', () => resolve(), { once: true });
          });
          slotFreed = null;
          continue;
        }
        try {
          const reply = await reader.call('XREADGROUP', 'GROUP', GROUP, consumer, 'COUNT', concurrency - inFlight.size, 'BLOCK', BLOCK_MS, 'STREAMS', ...streams, ...streams.map(() => '>'));
          for (const entry of entriesOf(reply as unknown[] | null)) take(entry.stream, entry.id, entry.fields);
        } catch (error) {
          if (signal.aborted) break;
          if (String(error).includes('NOGROUP')) await ensureGroups().catch(report);
          else report(error);
          await new Promise((resolve) => setTimeout(resolve, 1_000));
        }
      }
      await Promise.all(inFlight);
    } finally {
      for (const timer of timers) clearInterval(timer);
      // Holding nothing now, so the group can forget this consumer; holding calls, it would drop them.
      if (held.size === 0) for (const stream of streams) await writer.xgroup('DELCONSUMER', stream, GROUP, consumer).catch(() => undefined);
      reader.disconnect();
    }
  };

  const done = serve();
  return {
    done,
    stop: async () => {
      stopping.abort();
      await done;
    },
  };
}

/** Per stream as `[stream, messages]` pairs, or flattened to `stream, messages, …` when the reply came back as a map. */
function entriesOf(reply: unknown[] | null): { stream: string; id: string; fields: string[] }[] {
  const pairs: [string, [string, string[] | null][]][] = [];
  if (reply && typeof reply[0] === 'string') {
    for (let i = 0; i < reply.length; i += 2) pairs.push([reply[i] as string, reply[i + 1] as [string, string[] | null][]]);
  } else {
    pairs.push(...((reply ?? []) as [string, [string, string[] | null][]][]));
  }
  const entries: { stream: string; id: string; fields: string[] }[] = [];
  for (const [stream, messages] of pairs) for (const [id, fields] of messages) if (fields) entries.push({ stream, id, fields });
  return entries;
}

function fieldOf(fields: string[], name: string): string {
  for (let i = 0; i < fields.length; i += 2) if (fields[i] === name) return fields[i + 1] ?? '';
  return '';
}

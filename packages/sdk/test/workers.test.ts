import { describe, expect, test } from 'bun:test';
import type { ToolWork } from '@junction/shared/v1';
import { z } from 'zod';
import { ToolError, runWork, tools, type WorkerClient } from '../src/index.js';
import { handlersOf } from '../src/tools.js';
import { lambdaHandler, servePull } from '../src/workers.js';

function work(id: string, toolName = 'slow', input: unknown = { ms: 0 }): ToolWork {
  return {
    interrupt: {
      id,
      runId: 'run_1',
      rootRunId: 'run_1',
      frameId: 'frm_1',
      kind: 'tool_call',
      status: 'open',
      key: `tool_call:${id}`,
      payload: { toolName, input, queue: 'q' },
      resolution: null,
      dueAt: null,
      createdAt: new Date().toISOString(),
      resolvedAt: null,
    },
    tenantId: 'ten_1',
    queue: 'q',
    handout: 1,
    leaseUntil: new Date(Date.now() + 60_000).toISOString(),
  };
}

function client(options: { held?: boolean; failResolve?: boolean } = {}) {
  const renewed: string[] = [];
  const resolved: { id: string; resolution: Record<string, unknown>; by?: string }[] = [];
  const fake: WorkerClient = {
    toolCalls: {
      lease: async () => ({ calls: [] }),
      renew: async (id) => {
        renewed.push(id);
        return {
          held: options.held ?? true,
          leaseUntil: options.held === false ? null : new Date().toISOString(),
        };
      },
    },
    interrupts: {
      resolve: async (id, resolution, by) => {
        if (options.failResolve) throw new Error('the API is down');
        resolved.push({ id, resolution, by });
        return { interrupt: work(id).interrupt, applied: true };
      },
    },
  };
  return { fake, renewed, resolved };
}

const slow = tools.direct('slow', {
  input: z.object({ ms: z.number() }),
  execute: async ({ ms }, { signal }) => {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      signal.addEventListener('abort', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    return { slept: ms };
  },
});
const flaky = tools.direct('flaky', {
  input: z.object({}),
  execute: () => {
    throw new ToolError('try later', { retry: { maxAttempts: 3 }, usage: { 'api:calls': 1 } });
  },
});

describe('a worker running a call', () => {
  test('answers with the result, renewing the call while the handler runs', async () => {
    const { fake, renewed, resolved } = client();
    await runWork(fake, work('int_1', 'slow', { ms: 2_300 }), handlersOf([slow]), {
      leaseMs: 2_000,
      name: 'w1',
    });
    expect(renewed.length).toBeGreaterThanOrEqual(2);
    expect(resolved).toEqual([
      {
        id: 'int_1',
        resolution: { outcome: 'success', output: { slept: 2_300 }, startedAt: expect.any(String) },
        by: 'w1',
      },
    ]);
    // When the handler began, for the rate a tool's limit is checked by.
    expect(
      Date.now() - Date.parse(String(resolved[0]?.resolution.startedAt)),
    ).toBeGreaterThanOrEqual(2_300);
  });

  test('stops, and answers nothing, once the call is no longer its own', async () => {
    const { fake, resolved } = client({ held: false });
    await runWork(fake, work('int_1', 'slow', { ms: 10_000 }), handlersOf([slow]), {
      leaseMs: 2_000,
    });
    expect(resolved).toEqual([]);
  });

  test("answers a handler's ToolError with its retry and usage, and a tool it has no handler for as an error", async () => {
    const { fake, resolved } = client();
    await runWork(fake, work('int_1', 'flaky', {}), handlersOf([flaky]), { leaseMs: 60_000 });
    await runWork(fake, work('int_2', 'unknown', {}), handlersOf([flaky]), { leaseMs: 60_000 });
    expect(resolved[0]?.resolution).toEqual({
      outcome: 'error',
      errorText: 'try later',
      retry: { maxAttempts: 3 },
      usage: { 'api:calls': 1 },
      startedAt: expect.any(String),
    });
    expect(resolved[1]?.resolution).toMatchObject({
      outcome: 'error',
      errorText: expect.stringContaining('No handler for "unknown"'),
    });
  });

  test('a stopping worker lets its lease in hand finish, and runs what it brought before it stops', async () => {
    const { fake, resolved } = client();
    let leases = 0;
    let leaseSignal: AbortSignal | undefined;
    fake.toolCalls.lease = async (body, signal) => {
      leases += 1;
      leaseSignal = signal;
      expect(body.queues).toEqual(['a', 'b']);
      await Bun.sleep(200);
      return { calls: leases === 1 ? [work('int_1', 'slow', { ms: 100 })] : [] };
    };
    const worker = servePull(fake, { queue: ['a', 'b'], tools: [slow], onError: () => {} });
    await Bun.sleep(50);
    await worker.stop();

    expect(leaseSignal).toBeUndefined();
    expect(leases).toBe(1);
    expect(resolved).toEqual([
      {
        id: 'int_1',
        resolution: { outcome: 'success', output: { slept: 100 }, startedAt: expect.any(String) },
        by: 'worker',
      },
    ]);
  });

  test('a Lambda handler runs every call in the invoke, and fails the invoke if an answer could not be sent', async () => {
    const ok = client();
    await lambdaHandler(ok.fake, { tools: [slow] })({
      kind: 'junction.tool_calls',
      tenantId: 'ten_a',
      queue: 'q',
      calls: [work('int_1'), work('int_2')],
    });
    expect(ok.resolved.map((entry) => entry.id).sort()).toEqual(['int_1', 'int_2']);

    const down = client({ failResolve: true });
    await expect(
      lambdaHandler(down.fake, { tools: [slow], resolveRetryMs: 300 })({
        kind: 'junction.tool_calls',
        tenantId: 'ten_a',
        queue: 'q',
        calls: [work('int_1')],
      }),
    ).rejects.toThrow('the API is down');
  });
});

describe('an answer that could not be sent', () => {
  /** A tool that counts its runs: what must never go past one. */
  const counted = () => {
    let runs = 0;
    const tool = tools.direct('counted', {
      input: z.object({}),
      execute: async () => {
        runs += 1;
        return { run: runs };
      },
    });
    return { tool, runs: () => runs };
  };
  const unavailable = () => Object.assign(new Error('Service Unavailable'), { status: 503 });

  test('is sent again, with its hand-out, until it is in, the tool run once and the call kept meanwhile', async () => {
    const { tool, runs } = counted();
    const { fake, renewed } = client();
    const sent: { handout?: number }[] = [];
    fake.interrupts.resolve = async (id, _resolution, _by, _tenant, handout) => {
      sent.push({ handout });
      if (sent.length < 3) throw sent.length === 1 ? new TypeError('fetch failed') : unavailable();
      return { interrupt: work(id).interrupt, applied: true };
    };
    await runWork(fake, { ...work('int_1', 'counted', {}), handout: 2 }, handlersOf([tool]), { leaseMs: 2_000, resolveRetryMs: 10_000 });
    expect(runs()).toBe(1);
    expect(sent).toEqual([{ handout: 2 }, { handout: 2 }, { handout: 2 }]);
    expect(renewed).toEqual([]);
  });

  test('that landed with its response lost comes back replayed, and is not sent again', async () => {
    const { tool, runs } = counted();
    const { fake } = client();
    let tries = 0;
    fake.interrupts.resolve = async (id) => {
      tries += 1;
      if (tries === 1) throw new TypeError('socket hang up');
      return { interrupt: work(id).interrupt, applied: true, replayed: true };
    };
    await runWork(fake, work('int_1', 'counted', {}), handlersOf([tool]), { leaseMs: 60_000, resolveRetryMs: 10_000 });
    expect([runs(), tries]).toEqual([1, 2]);
  });

  test('for a call closed meanwhile (404, 409) is done with; a refusal of the answer itself is thrown, not retried', async () => {
    for (const status of [404, 409]) {
      const { fake } = client();
      let tries = 0;
      fake.interrupts.resolve = async () => {
        tries += 1;
        throw Object.assign(new Error('closed'), { status });
      };
      await runWork(fake, work('int_1', 'slow', {}), handlersOf([slow]), { leaseMs: 60_000, resolveRetryMs: 10_000 });
      expect(tries).toBe(1);
    }
    const { fake } = client();
    let tries = 0;
    fake.interrupts.resolve = async () => {
      tries += 1;
      throw Object.assign(new Error('`usage` is not an object'), { status: 422 });
    };
    await expect(runWork(fake, work('int_1', 'slow', {}), handlersOf([slow]), { leaseMs: 60_000, resolveRetryMs: 10_000 })).rejects.toThrow('usage');
    expect(tries).toBe(1);
  });

  test('keeps the call while it is being sent again, so it is not handed to another worker', async () => {
    const { fake, renewed } = client();
    let tries = 0;
    fake.interrupts.resolve = async (id) => {
      tries += 1;
      if (Date.now() < started + 2_300) throw unavailable();
      return { interrupt: work(id).interrupt, applied: true };
    };
    const started = Date.now();
    await runWork(fake, work('int_1', 'slow', {}), handlersOf([slow]), { leaseMs: 2_000, resolveRetryMs: 10_000 });
    expect(tries).toBeGreaterThan(1);
    expect(renewed.length).toBeGreaterThanOrEqual(2);
  });
});

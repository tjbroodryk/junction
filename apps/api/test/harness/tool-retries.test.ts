import { describe, expect, test } from 'bun:test';
import { isToolUIPart } from 'ai';
import { ConflictingState, InvariantViolation } from '../../src/kernel/index.js';
import { DEFAULT_RETRY, backoffMs } from '../../src/harness/domain/retry.js';
import { MemoryResourceGate } from '../../src/harness/infrastructure/memory/memory-resource-gate.js';
import type { PolicySpec } from '../../src/limits/domain/policy.js';
import { TENANT, readFileTool, settled, stepFrames, tickTo, world, type World } from './support.js';

const callIt = (id: string) => ({ toolCalls: [{ toolCallId: id, toolName: 'read_file', input: { path: 'a' } }] });
const agent = { kind: 'agent' as const, name: 'agent', model: 'primary', tools: [readFileTool()] };

async function openCall(w: World, runId: string) {
  const call = (await w.interrupts.openUnderRoot(TENANT, runId)).find((interrupt) => interrupt.kind === 'tool_call');
  if (!call) throw new Error('no open tool call');
  return call;
}

describe('backoff strategies', () => {
  const policy = (strategy: 'exponential' | 'linear' | 'fixed') => ({ ...DEFAULT_RETRY, strategy, initialDelayMs: 1_000, multiplier: 2 });
  // Jitter adds up to a tenth, deterministically per attempt.
  const near = (value: number, base: number) => value >= base && value <= base * 1.1;

  test('exponential multiplies, linear adds, fixed stays', () => {
    expect(near(backoffMs(policy('exponential'), 3), 4_000)).toBe(true);
    expect(near(backoffMs(policy('linear'), 3), 3_000)).toBe(true);
    expect(near(backoffMs(policy('fixed'), 3), 1_000)).toBe(true);
  });

  test('the default is still base three from ten seconds, capped', () => {
    expect(near(backoffMs(DEFAULT_RETRY, 2), 30_000)).toBe(true);
    expect(near(backoffMs(DEFAULT_RETRY, 9), 300_000)).toBe(true);
  });
});

describe('a provider 429', () => {
  test('backs off its own step only: its reservation is refunded and nobody else waits for it', async () => {
    const calls = `${TENANT}::llm::synthetic::primary::api-call`;
    let gate!: MemoryResourceGate;
    const w = world([{ fail: { status: 429, message: 'slow down' } }, { text: 'b' }, { text: 'a' }], {
      gate: (clock) => (gate = new MemoryResourceGate(clock, { [calls]: { capacity: 2, refillAmount: 1, refillPeriodMs: 60_000 } })),
    });
    const plain = { kind: 'agent' as const, name: 'agent', model: 'primary' };

    const a = await w.runs.start({ tenantId: TENANT, definition: plain, input: 'a' });
    await settled(w, a.run.id);
    const b = await w.runs.start({ tenantId: TENANT, definition: plain, input: 'b' });

    // B runs at once on the capacity A's refused call gave back.
    expect((await settled(w, b.run.id)).status).toBe('completed');
    expect(gate.available(calls)).toBe(1);
    expect((await stepFrames(w, a.run.id))[0]?.status).toBe('retry_wait');

    expect((await tickTo(w, a.run.id)).status).toBe('completed');
  });
});

describe('retryable tool errors', () => {
  test('a retryable error waits out its backoff, is handed out again, and the model never sees it', async () => {
    const w = world([callIt('c1'), { text: 'the file says hi' }]);
    const { run } = await w.runs.start({ tenantId: TENANT, definition: agent, input: { prompt: 'read' } });
    await settled(w, run.id);
    const first = await openCall(w, run.id);

    await w.interrupts.resolve(
      TENANT,
      first.id,
      { outcome: 'error', errorText: 'upstream 503', retry: { strategy: 'fixed', initialDelayMs: 5_000 } },
      'test',
    );
    await settled(w, run.id);

    const waiting = await openCall(w, run.id);
    expect(waiting.payload).toMatchObject({ awaitingRetry: true, attempt: 2, lastError: 'upstream 503' });
    expect(Date.parse(String(waiting.payload.retryAt)) - w.clock.now().getTime()).toBeGreaterThanOrEqual(5_000);
    // Not yet: the attempt has not been handed out.
    await expect(w.interrupts.resolve(TENANT, waiting.id, { outcome: 'success', output: 'hi' }, 'test')).rejects.toBeInstanceOf(ConflictingState);
    expect(w.model.requests).toHaveLength(1);

    await tickTo(w, run.id);
    const again = await openCall(w, run.id);
    expect(again.payload.awaitingRetry).toBe(false);

    await w.interrupts.resolve(TENANT, again.id, { outcome: 'success', output: { content: 'hi' } }, 'test');
    const done = await settled(w, run.id);
    expect(done.status).toBe('completed');
    const assistant = w.model.requests[1]!.messages.find((message) => message.role === 'assistant')!;
    const part = assistant.parts.find(isToolUIPart) as { state: string };
    expect(part.state).toBe('output-available');
  });

  test('when attempts run out the error is reported like any other', async () => {
    const w = world([callIt('c1'), { text: 'it failed' }]);
    const { run } = await w.runs.start({ tenantId: TENANT, definition: agent, input: { prompt: 'read' } });
    await settled(w, run.id);
    const retry = { strategy: 'linear' as const, initialDelayMs: 1_000, maxAttempts: 2 };

    await w.interrupts.resolve(TENANT, (await openCall(w, run.id)).id, { outcome: 'error', errorText: 'boom', retry }, 'test');
    await tickTo(w, run.id);
    await w.interrupts.resolve(TENANT, (await openCall(w, run.id)).id, { outcome: 'error', errorText: 'boom again', retry }, 'test');
    const done = await settled(w, run.id);

    expect(done.status).toBe('completed');
    const assistant = w.model.requests[1]!.messages.find((message) => message.role === 'assistant')!;
    const part = assistant.parts.find(isToolUIPart) as { state: string; errorText: string };
    expect(part).toMatchObject({ state: 'output-error', errorText: 'boom again' });
  });

  test('retry goes with an error only, and a bad policy is refused', async () => {
    const w = world([callIt('c1'), { text: 'x' }]);
    const { run } = await w.runs.start({ tenantId: TENANT, definition: agent, input: { prompt: 'read' } });
    await settled(w, run.id);
    const call = await openCall(w, run.id);

    await expect(
      w.interrupts.resolve(TENANT, call.id, { outcome: 'success', output: 1, retry: { initialDelayMs: 1 } }, 'test'),
    ).rejects.toBeInstanceOf(InvariantViolation);
    await expect(
      w.interrupts.resolve(TENANT, call.id, { outcome: 'error', retry: { strategy: 'quadratic' } }, 'test'),
    ).rejects.toBeInstanceOf(InvariantViolation);
  });

  test('a retry goes back through the tool\'s resources and queues behind whoever is waiting for them', async () => {
    const slot = `${TENANT}::github:api`;
    const oneAtATime: Omit<PolicySpec, 'pattern'> = { capacity: 1, refillAmount: 0, refillPeriodMs: 1_000, returnsOnRelease: true };
    let gate!: MemoryResourceGate;
    const w = world([callIt('c1'), callIt('c2'), { text: 'b done' }, { text: 'a done' }], {
      gate: (clock) => (gate = new MemoryResourceGate(clock, { [slot]: oneAtATime })),
    });
    const limited = { ...agent, tools: [{ ...readFileTool(), resources: [{ key: 'github:api' }] }] };

    const a = await w.runs.start({ tenantId: TENANT, definition: limited, input: { prompt: 'a' } });
    await settled(w, a.run.id);
    const b = await w.runs.start({ tenantId: TENANT, definition: limited, input: { prompt: 'b' } });
    await settled(w, b.run.id);

    // A's call fails retryably: its slot comes back at once, and B, queued for it, gets it.
    await w.interrupts.resolve(
      TENANT,
      (await openCall(w, a.run.id)).id,
      { outcome: 'error', errorText: '429', retry: { strategy: 'fixed', initialDelayMs: 1_000 } },
      'test',
    );
    await settled(w, b.run.id);
    const bCall = await openCall(w, b.run.id);
    expect(bCall.payload.awaitingRetry).toBeUndefined();

    // A's backoff is up, but B holds the slot: A's retry parks behind it.
    await tickTo(w, a.run.id);
    const aParked = await w.interrupts.openUnderRoot(TENANT, a.run.id);
    expect(aParked.map((interrupt) => interrupt.kind).sort()).toEqual(['resource', 'tool_call']);
    expect((await openCall(w, a.run.id)).payload.awaitingRetry).toBe(true);

    // B finishes; the drain hands the slot to A's retry, which goes out.
    await w.interrupts.resolve(TENANT, bCall.id, { outcome: 'success', output: 'ok' }, 'test');
    await settled(w, a.run.id);
    const aAgain = await openCall(w, a.run.id);
    expect(aAgain.payload.awaitingRetry).toBe(false);
    await w.interrupts.resolve(TENANT, aAgain.id, { outcome: 'success', output: 'ok' }, 'test');
    expect((await settled(w, a.run.id)).status).toBe('completed');
    expect(gate.openReservations()).toBe(0);
  });
});

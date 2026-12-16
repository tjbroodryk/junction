import { describe, expect, test } from 'bun:test';
import type { LapsedReservation, ResourceGate, ResourceRequest, ResourceVerdict } from '../../src/harness/application/ports.js';
import type { ResourceClaim, Usage } from '../../src/harness/domain/resources.js';
import { TENANT, settled, stepFrames, tickTo, world } from './support.js';

/**
 * A gate the test decides for. The limiter's own arithmetic is tested against
 * Postgres; these are about what the harness does with each verdict.
 */
class ScriptedGate implements ResourceGate {
  readonly verdicts: ResourceVerdict[] = [];
  readonly acquired: ResourceRequest[] = [];
  readonly settled: { reservationId: string; claims: readonly ResourceClaim[]; usage: Usage | null }[] = [];
  readonly refunded: string[] = [];
  /** Asks that throw before the gate answers again, as an unreachable limiter would. */
  down = 0;
  /** The first reservation asked about may go out then, and says so every time; the rest at once. */
  holdFirst: Date | null = null;
  readonly dispatched: string[] = [];

  async paceAt(reservationId: string): Promise<Date> {
    this.dispatched.push(reservationId);
    return this.holdFirst && reservationId === this.dispatched[0] ? this.holdFirst : new Date(0);
  }

  async acquire(request: ResourceRequest): Promise<ResourceVerdict> {
    this.acquired.push(request);
    if (this.down > 0) {
      this.down -= 1;
      throw new Error('connect ECONNREFUSED');
    }
    return this.verdicts.shift() ?? { outcome: 'granted', reservationId: `rsv_${request.frame.id}_${request.frame.attempt}`, notBefore: new Date(0) };
  }

  async settle(reservationId: string, claims: readonly ResourceClaim[], usage: Usage | null): Promise<void> {
    this.settled.push({ reservationId, claims, usage });
  }

  async refund(reservationId: string): Promise<void> {
    this.refunded.push(reservationId);
  }

  async listLapsed(): Promise<LapsedReservation[]> {
    return [];
  }

  async renew(): Promise<void> {}

  async lapse(): Promise<void> {}

  async openReservation(): Promise<null> {
    return null;
  }
}

const agent = { kind: 'agent', name: 'agent', model: 'primary' } as const;

/** The gate's last request. */
const request = (gate: ScriptedGate): ResourceRequest => {
  const last = gate.acquired.at(-1);
  if (!last) throw new Error('the gate was never asked');
  return last;
};

describe('resource gate', () => {
  test('a step without capacity parks, keeps its attempt, and runs once the drain grants it', async () => {
    const gate = new ScriptedGate();
    const w = world([{ text: 'hi' }], { gate });
    gate.verdicts.push({ outcome: 'parked', readyAt: new Date(w.clock.now().getTime() + 1_000), resourceKey: 'k' });

    const { run } = await w.runs.start({ tenantId: TENANT, definition: agent, input: 'go' });
    const parked = await settled(w, run.id);
    expect(parked.status).toBe('waiting');
    expect(w.model.requests).toHaveLength(0);
    const [waiting] = await stepFrames(w, run.id);
    expect(waiting?.status).toBe('resource_wait');
    const [open] = await w.interrupts.openUnderRoot(TENANT, run.id);
    expect(open?.kind).toBe('resource');

    const done = await tickTo(w, run.id);
    expect(done.status).toBe('completed');
    const [finished] = await stepFrames(w, run.id);
    // Waiting was not an attempt, so every ask uses the same reservation id:
    // refused, taken by the drain on the step's behalf, replayed by the step.
    expect(finished?.attempt).toBe(1);
    expect(gate.acquired.map((request) => request.frame.attempt)).toEqual([1, 1, 1]);
    const [answered] = (await w.store.loadRunState(run.id))?.interrupts ?? [];
    expect(answered?.resolution).toMatchObject({ reservationId: expect.stringContaining('rsv_') });
  });

  test('a grant whose interrupt closed after the drain read its window gives the reservation straight back', async () => {
    const gate = new ScriptedGate();
    const w = world([{ text: 'hi' }], { gate });
    gate.verdicts.push({ outcome: 'parked', readyAt: new Date(w.clock.now().getTime() + 1_000), resourceKey: 'k' });
    const { run } = await w.runs.start({ tenantId: TENANT, definition: agent, input: 'go' });
    await settled(w, run.id);
    const [parked] = await w.interrupts.openUnderRoot(TENANT, run.id);

    // The drain has read its window; the run's interrupt closes before its answer goes out.
    const acquire = gate.acquire.bind(gate);
    gate.acquire = async (request) => {
      await w.store.resolveInterrupt(parked?.id ?? '', { closed: true }, null, 'cancelled');
      return acquire(request);
    };
    const drained = await w.drains.drain('k');

    expect(drained.granted).toBe(1);
    expect(gate.refunded).toEqual([`rsv_${request(gate).frame.id}_1`]);
  });

  test('two drains of one key in the same process grant each waiter once, not once each', async () => {
    const gate = new ScriptedGate();
    const w = world([{ text: 'a' }, { text: 'b' }, { text: 'c' }], { gate });
    // The first refused: everything after it parks behind it without asking.
    gate.verdicts.push({ outcome: 'parked', readyAt: new Date(w.clock.now().getTime() + 1_000), resourceKey: `${TENANT}::llm::synthetic::primary::api-call` });
    for (let index = 0; index < 3; index += 1) {
      const { run } = await w.runs.start({ tenantId: TENANT, definition: agent, input: 'go' });
      await settled(w, run.id);
    }
    const asked = gate.acquired.length;

    const [first, second] = await Promise.all([
      w.drains.drain(`${TENANT}::llm::synthetic::primary::api-call`),
      w.drains.drain(`${TENANT}::llm::synthetic::primary::api-call`),
    ]);

    expect(first.granted + second.granted).toBe(3);
    expect(first.busy || second.busy).toBe(true);
    expect(gate.acquired.length - asked).toBe(3);
    expect(gate.refunded).toEqual([]);
  });

  test('a step does not jump a queue: with someone parked on its key it parks without asking', async () => {
    const gate = new ScriptedGate();
    const w = world([{ text: 'a' }, { text: 'b' }], { gate });
    gate.verdicts.push({ outcome: 'parked', readyAt: new Date(w.clock.now().getTime() + 1_000), resourceKey: `${TENANT}::llm::synthetic::primary::api-call` });

    const first = await w.runs.start({ tenantId: TENANT, definition: agent, input: 'go' });
    await settled(w, first.run.id);
    const second = await w.runs.start({ tenantId: TENANT, definition: agent, input: 'go' });
    await settled(w, second.run.id);

    // The second never asked: the gate would have granted it.
    expect(gate.acquired).toHaveLength(1);
    expect((await stepFrames(w, second.run.id))[0]?.status).toBe('resource_wait');

    await tickTo(w, first.run.id);
    expect((await w.store.getRun(first.run.id))?.status).toBe('completed');
    expect((await settled(w, second.run.id)).status).toBe('completed');
  });

  test('a step booked a while ahead lets go of its run, opens nothing, and runs when woken at its time', async () => {
    const gate = new ScriptedGate();
    const w = world([{ text: 'hi' }], { gate });
    const at = new Date(w.clock.now().getTime() + 5_000);
    gate.verdicts.push({ outcome: 'granted', reservationId: 'rsv_booked', notBefore: at }, { outcome: 'granted', reservationId: 'rsv_booked', notBefore: at });

    const { run } = await w.runs.start({ tenantId: TENANT, definition: agent, input: 'go' });
    const waiting = await settled(w, run.id);
    expect(waiting.status).toBe('waiting');
    expect(w.model.requests).toHaveLength(0);
    const [frame] = await stepFrames(w, run.id);
    expect(frame).toMatchObject({ status: 'resource_wait', nextAttemptAt: at });
    expect(await w.interrupts.openUnderRoot(TENANT, run.id)).toEqual([]);

    const done = await tickTo(w, run.id);
    expect(done.status).toBe('completed');
    // The booking, then the step's replay of it once its time had come; one attempt.
    expect(gate.acquired.map((request) => request.frame.attempt)).toEqual([1, 1]);
    expect(w.clock.now().getTime()).toBeGreaterThanOrEqual(at.getTime());
  });

  test("a repeat claims its resources at every iteration's start, so a rate key paces the loop", async () => {
    const gate = new ScriptedGate();
    const w = world([], { gate });
    const at = new Date(w.clock.now().getTime() + 1_000);
    // The first iteration goes now; the second is booked a second ahead, as a 1/s key would.
    gate.verdicts.push(
      { outcome: 'granted', reservationId: 'rsv_0', notBefore: new Date(0) },
      { outcome: 'granted', reservationId: 'rsv_1', notBefore: at },
      { outcome: 'granted', reservationId: 'rsv_1', notBefore: at },
    );
    const def = {
      kind: 'workflow' as const,
      schemaVersion: 1 as const,
      name: 'poller',
      inputSchema: { type: 'object' },
      nodes: [
        {
          id: 'poll',
          type: 'repeat' as const,
          maxIterations: 5,
          block: { nodes: [], output: { $expr: 'iteration' } },
          until: { $expr: 'iteration == 2' },
          policy: { resources: [{ key: 'poll:export' }] },
        },
      ],
      output: { $expr: 'nodes.poll.output' },
    };

    const { run } = await w.runs.start({ tenantId: TENANT, definition: def, input: {} });
    const waiting = await settled(w, run.id);
    expect(waiting.status).toBe('waiting');
    const booked = (await stepFrames(w, run.id)).find((frame) => frame.key === 'node:poll/iteration:1:start');
    expect(booked).toMatchObject({ status: 'resource_wait', nextAttemptAt: at });

    const done = await tickTo(w, run.id);
    expect(done.status).toBe('completed');
    expect(done.output).toBe(2);
    const asked = gate.acquired.filter((request) => request.claims.some((claim) => claim.key === `${TENANT}::poll:export`));
    // Three iterations, one booked ahead and asked again at its time; the repeat's own frame claims nothing.
    expect(asked.map((request) => request.frame.kind)).toEqual(['workflow.repeat_start', 'workflow.repeat_start', 'workflow.repeat_start', 'workflow.repeat_start']);
  });

  describe('steps an advance runs side by side', () => {
    const fanOut = {
      kind: 'workflow' as const,
      schemaVersion: 1 as const,
      name: 'fan-out',
      inputSchema: { type: 'object' },
      nodes: [
        {
          id: 'each',
          type: 'map' as const,
          items: { $expr: '[1, 2, 3]' },
          as: 'n',
          concurrency: 3,
          block: {
            nodes: [
              {
                id: 'add',
                type: 'tool' as const,
                tool: { type: 'direct' as const, name: 'add', inputSchema: { type: 'object' } },
                args: { n: { $expr: 'n' } },
              },
            ],
            output: { $expr: 'nodes.add.output' },
          },
        },
      ],
      output: { $expr: 'nodes.each.output' },
    };
    /** The run waits on its three calls once they are out; each asked the gate for its tool's invocation. */
    const calledOut = async (w: ReturnType<typeof world>, runId: string) =>
      (await w.interrupts.openUnderRoot(TENANT, runId)).filter((interrupt) => interrupt.kind === 'tool_call');

    class TogetherGate extends ScriptedGate {
      readonly together: ResourceRequest[][] = [];
      apart = false;
      async acquireTogether(requests: readonly ResourceRequest[]) {
        this.together.push([...requests]);
        if (this.apart) return null;
        return { notBefore: new Date(0), reservationIds: requests.map(({ frame }) => `rsv_${frame.id}_${frame.attempt}`) };
      }
    }

    test('ask for capacity as one, a reservation each, and run', async () => {
      const gate = new TogetherGate();
      const w = world([], { gate });
      const { run } = await w.runs.start({ tenantId: TENANT, definition: fanOut, input: {} });

      expect((await settled(w, run.id)).status).toBe('waiting');
      expect(await calledOut(w, run.id)).toHaveLength(3);
      expect(gate.together.map((batch) => batch.length)).toEqual([3]);
      expect(new Set(gate.together[0]!.map(({ frame }) => frame.id)).size).toBe(3);
      // Nobody asked on their own.
      expect(gate.acquired).toEqual([]);
    });

    test('that cannot go together each ask on their own', async () => {
      const gate = new TogetherGate();
      gate.apart = true;
      const w = world([], { gate });
      const { run } = await w.runs.start({ tenantId: TENANT, definition: fanOut, input: {} });

      expect((await settled(w, run.id)).status).toBe('waiting');
      expect(await calledOut(w, run.id)).toHaveLength(3);
      expect(gate.together).toHaveLength(1);
      expect(gate.acquired).toHaveLength(3);
    });
  });

  test('cancelling a run the drain granted but that never ran refunds the reservation', async () => {
    const gate = new ScriptedGate();
    const w = world([{ text: 'hi' }], { gate });
    gate.verdicts.push({ outcome: 'parked', readyAt: new Date(w.clock.now().getTime() + 1_000), resourceKey: 'k' });

    const { run } = await w.runs.start({ tenantId: TENANT, definition: agent, input: 'go' });
    await settled(w, run.id);
    // Granted on the run's behalf, and cancelled before it wakes.
    w.clock.advance(1_000);
    await w.drains.drain('k');
    await w.runs.cancel(TENANT, run.id, 'stop');
    const done = await settled(w, run.id);

    expect(done.status).toBe('cancelled');
    expect(w.model.requests).toHaveLength(0);
    expect(gate.refunded).toEqual([expect.stringContaining('rsv_')]);
  });

  test("a model call settles the provider's usage against its claims", async () => {
    const gate = new ScriptedGate();
    const w = world([{ text: 'hi', usage: { inputTokens: 40, outputTokens: 7 } }], { gate });

    const { run } = await w.runs.start({ tenantId: TENANT, definition: agent, input: 'go' });
    await settled(w, run.id);

    expect(gate.settled).toHaveLength(1);
    expect(gate.settled[0]?.usage).toMatchObject({ 'api-call': 1, 'input-tokens': 40, 'output-tokens': 7 });
  });

  test('a call on the platform key also claims platform capacity; one on the tenant key does not', async () => {
    const gate = new ScriptedGate();
    const w = world([{ text: 'a' }, { text: 'b' }], { gate });

    const first = await w.runs.start({ tenantId: TENANT, definition: agent, input: 'go' });
    await settled(w, first.run.id);
    w.model.paidBy = 'tenant';
    const second = await w.runs.start({ tenantId: TENANT, definition: agent, input: 'go' });
    await settled(w, second.run.id);

    const keys = (index: number) => gate.acquired[index]?.claims.map((claim) => claim.key) ?? [];
    expect(keys(0)).toContain(`${TENANT}::llm::synthetic::primary::input-tokens`);
    expect(keys(0)).toContain('platform::llm::synthetic::primary::input-tokens');
    expect(keys(1).some((key) => key.startsWith('platform::'))).toBe(false);

    // Output reserves the model's ceiling; cache meters are report-only.
    const output = gate.acquired[0]?.claims.find((claim) => claim.key === `${TENANT}::llm::synthetic::primary::output-tokens`);
    expect(output?.estimate).toBe(64_000);
    const cache = gate.acquired[0]?.claims.find((claim) => claim.meter === 'cache-read-input-tokens');
    expect(cache?.estimate).toBe(0);
  });

  test('a step resolves whose key it uses once, and is called on the key it was metered for', async () => {
    const gate = new ScriptedGate();
    const w = world([{ text: 'a' }], { gate });
    let resolved = 0;
    const credential = w.model.credential.bind(w.model);
    w.model.credential = async () => {
      resolved += 1;
      // The payer changes after the first resolution: a step that asked twice would claim on one key and call on the other.
      const answer = await credential();
      w.model.paidBy = 'tenant';
      return answer;
    };

    const { run } = await w.runs.start({ tenantId: TENANT, definition: agent, input: 'go' });
    await settled(w, run.id);

    expect(resolved).toBe(1);
    expect(gate.acquired[0]?.claims.some((claim) => claim.key.startsWith('platform::'))).toBe(true);
    expect(w.model.requests[0]?.credential.payer).toBe('platform');
  });

  test('a step whose time has come but which would go out in a burst waits until the gate says go, on the same attempt', async () => {
    const gate = new ScriptedGate();
    const w = world([{ text: 'hi' }], { gate });
    // Whatever the step's reservation is, held three seconds past its booked time.
    const at = new Date(w.clock.now().getTime() + 3_000);
    gate.holdFirst = at;

    const { run } = await w.runs.start({ tenantId: TENANT, definition: agent, input: 'go' });
    const waiting = await settled(w, run.id);
    expect(waiting.status).toBe('waiting');
    expect(w.model.requests).toHaveLength(0);
    expect((await stepFrames(w, run.id))[0]).toMatchObject({ status: 'resource_wait', nextAttemptAt: at, attempt: 1 });

    const done = await tickTo(w, run.id);
    expect(done.status).toBe('completed');
    expect(w.clock.now().getTime()).toBeGreaterThanOrEqual(at.getTime());
    // Asked before it waited and again when it came back: one reservation, so one attempt.
    expect(new Set(gate.dispatched).size).toBe(1);
    expect(gate.dispatched.length).toBeGreaterThanOrEqual(2);
  });

  test('a step whose limiter cannot be reached waits on the same attempt, however long, and runs once it can', async () => {
    const gate = new ScriptedGate();
    const w = world([{ text: 'hi' }], { gate });
    // More than any retry policy allows, so a spent attempt per failure would fail the run.
    gate.down = 8;

    const { run } = await w.runs.start({ tenantId: TENANT, definition: agent, input: 'go' });
    const waiting = await settled(w, run.id);
    expect(waiting.status).toBe('waiting');
    expect((await stepFrames(w, run.id))[0]).toMatchObject({ status: 'resource_wait', attempt: 1 });

    let done = waiting;
    for (let tick = 0; tick < 20 && done.status !== 'completed'; tick += 1) done = await tickTo(w, run.id);
    expect(done.status).toBe('completed');
    expect(new Set(gate.acquired.map((request) => request.frame.attempt))).toEqual(new Set([1]));
    expect(gate.acquired).toHaveLength(9);
  });

  test('a step that can never fit fails the run', async () => {
    const gate = new ScriptedGate();
    const w = world([{ text: 'hi' }], { gate });
    gate.verdicts.push({ outcome: 'impossible', resourceKey: 'k', message: 'k needs 10, more than its capacity of 5.' });

    const { run } = await w.runs.start({ tenantId: TENANT, definition: agent, input: 'go' });
    const done = await settled(w, run.id);
    expect(done.status).toBe('failed');
    expect(done.error?.kind).toBe('limit_impossible');
    expect(w.model.requests).toHaveLength(0);
  });

  test('a failed call refunds its reservation', async () => {
    const gate = new ScriptedGate();
    const w = world([{ fail: { status: 401, message: 'bad key' } }], { gate });

    const { run } = await w.runs.start({ tenantId: TENANT, definition: agent, input: 'go' });
    await settled(w, run.id);
    expect(gate.refunded).toHaveLength(1);
    expect(gate.settled).toHaveLength(0);
  });

  test('cancelling a run parked on a resource cancels its frame', async () => {
    const gate = new ScriptedGate();
    const w = world([{ text: 'hi' }], { gate });
    gate.verdicts.push({ outcome: 'parked', readyAt: new Date(w.clock.now().getTime() + 60_000), resourceKey: 'k' });

    const { run } = await w.runs.start({ tenantId: TENANT, definition: agent, input: 'go' });
    await settled(w, run.id);
    await w.runs.cancel(TENANT, run.id, 'stop');
    const done = await settled(w, run.id);

    expect(done.status).toBe('cancelled');
    const [frame] = await stepFrames(w, run.id);
    expect(frame?.status).toBe('cancelled');
    expect(await w.interrupts.openUnderRoot(TENANT, run.id)).toHaveLength(0);
  });
});

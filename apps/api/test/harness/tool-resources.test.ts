import { describe, expect, test } from 'bun:test';
import type { WorkflowDefinition } from '@junction/shared/v1';
import { DefinitionInvalid, InvariantViolation } from '../../src/kernel/index.js';
import { MemoryResourceGate } from '../../src/harness/infrastructure/memory/memory-resource-gate.js';
import type { PolicySpec } from '../../src/limits/domain/policy.js';
import { TENANT, readFileTool, settled, world } from './support.js';

/**
 * Resources a caller declares, held for as long as the work they stand for
 * is out: a tool call until its result, a child until it finishes, a
 * workflow run until it ends. On the memory limiter, so the arithmetic is the
 * real one.
 */
const SLOT = `${TENANT}::github:api`;
const oneAtATime: Omit<PolicySpec, 'pattern'> = { capacity: 1, refillAmount: 0, refillPeriodMs: 1_000, returnsOnRelease: true };

function limited(policies: Record<string, Omit<PolicySpec, 'pattern'>>, turns: Parameters<typeof world>[0]) {
  let gate!: MemoryResourceGate;
  const w = world(turns, { gate: (clock) => (gate = new MemoryResourceGate(clock, policies)) });
  return { w, gate };
}

const githubTool = { ...readFileTool(), resources: [{ key: 'github:api' }] };
const callIt = (id: string) => ({ toolCalls: [{ toolCallId: id, toolName: 'read_file', input: { path: 'a' } }] });
const agent = { kind: 'agent' as const, name: 'agent', model: 'primary', tools: [githubTool] };

describe('tool resources', () => {
  test('a tool call holds its slot until the result arrives, and the next call waits for it', async () => {
    const { w } = limited({ [SLOT]: oneAtATime }, [callIt('c1'), callIt('c2'), { text: 'done' }, { text: 'done' }]);
    const first = await w.runs.start({ tenantId: TENANT, definition: agent, input: { prompt: 'go' } });
    await settled(w, first.run.id);
    const second = await w.runs.start({ tenantId: TENANT, definition: agent, input: { prompt: 'go' } });
    await settled(w, second.run.id);

    const [call] = await w.interrupts.openUnderRoot(TENANT, first.run.id);
    expect(call?.kind).toBe('tool_call');
    const [parked] = await w.interrupts.openUnderRoot(TENANT, second.run.id);
    // The second dispatch never reached its caller: it is queued for the slot.
    expect(parked?.kind).toBe('resource');

    await w.interrupts.resolve(TENANT, call!.id, { outcome: 'success', output: 'hi' }, 'test');
    await settled(w, first.run.id);
    const [handedOut] = await w.interrupts.openUnderRoot(TENANT, second.run.id);
    expect(handedOut?.kind).toBe('tool_call');
  });

  test("a turn's only call holds its reservation alone, and gives it back the moment it is answered", async () => {
    const { w, gate } = limited({ [SLOT]: oneAtATime }, [callIt('c1'), { text: 'done' }]);
    const { run } = await w.runs.start({ tenantId: TENANT, definition: agent, input: { prompt: 'go' } });
    await settled(w, run.id);
    const [call] = await w.interrupts.openUnderRoot(TENANT, run.id);
    expect(call?.soleHolder).toBe(true);
    // Kept off the payload, which is what a worker is handed.
    expect(call?.payload.reservationId).toBeUndefined();
    expect(gate.available(SLOT)).toBe(0);

    const looked: string[] = [];
    const holding = w.store.interruptsHolding.bind(w.store);
    w.store.interruptsHolding = async (runId, reservationId) => {
      looked.push(reservationId);
      return holding(runId, reservationId);
    };
    await w.interrupts.resolve(TENANT, call!.id, { outcome: 'success', output: 'hi' }, 'test');
    expect(gate.available(SLOT)).toBe(1);
    expect(looked).toEqual([]);
  });

  test("calls sharing a turn's reservation give it back only when the last of them is answered", async () => {
    const twoSlots: Omit<PolicySpec, 'pattern'> = { ...oneAtATime, capacity: 2 };
    const both = { toolCalls: [...callIt('c1').toolCalls, ...callIt('c2').toolCalls] };
    const { w, gate } = limited({ [SLOT]: twoSlots }, [both, { text: 'done' }]);
    const { run } = await w.runs.start({ tenantId: TENANT, definition: agent, input: { prompt: 'go' } });
    await settled(w, run.id);
    const [first, second] = await w.interrupts.openUnderRoot(TENANT, run.id);
    expect(first?.soleHolder).toBe(false);
    expect(gate.available(SLOT)).toBe(0);

    await w.interrupts.resolve(TENANT, first!.id, { outcome: 'success', output: 'one' }, 'test');
    expect(gate.available(SLOT)).toBe(0);
    await w.interrupts.resolve(TENANT, second!.id, { outcome: 'success', output: 'two' }, 'test');
    expect(gate.available(SLOT)).toBe(2);
  });

  test('a step looks for its grant only when it is coming back from waiting for one', async () => {
    const { w } = limited({ [SLOT]: oneAtATime }, [callIt('c1'), callIt('c2'), { text: 'done' }, { text: 'done' }]);
    const looked: string[] = [];
    const find = w.store.findInterrupt.bind(w.store);
    w.store.findInterrupt = async (runId, key) => {
      if (key.startsWith('resource:')) looked.push(runId);
      return find(runId, key);
    };
    const first = await w.runs.start({ tenantId: TENANT, definition: agent, input: { prompt: 'go' } });
    await settled(w, first.run.id);
    const second = await w.runs.start({ tenantId: TENANT, definition: agent, input: { prompt: 'go' } });
    await settled(w, second.run.id);
    // Neither had waited, so neither looked; the second is now queued.
    expect(looked).toEqual([]);

    const [call] = await w.interrupts.openUnderRoot(TENANT, first.run.id);
    await w.interrupts.resolve(TENANT, call!.id, { outcome: 'success', output: 'hi' }, 'test');
    await settled(w, second.run.id);
    // The second came back from the queue and read its grant.
    expect(looked).toContain(second.run.id);
    expect((await w.interrupts.openUnderRoot(TENANT, second.run.id)).map((interrupt) => interrupt.kind)).toEqual(['tool_call']);
  });

  test('a tool that declares nothing is still limited by a policy on its own key', async () => {
    const plain = { kind: 'agent' as const, name: 'agent', model: 'primary', tools: [readFileTool()] };
    const { w } = limited({ [`${TENANT}::tool::read_file::invocation`]: oneAtATime }, [callIt('c1'), callIt('c2')]);
    const first = await w.runs.start({ tenantId: TENANT, definition: plain, input: { prompt: 'go' } });
    await settled(w, first.run.id);
    const second = await w.runs.start({ tenantId: TENANT, definition: plain, input: { prompt: 'go' } });
    await settled(w, second.run.id);

    expect((await w.interrupts.openUnderRoot(TENANT, first.run.id)).map((interrupt) => interrupt.kind)).toEqual(['tool_call']);
    expect((await w.interrupts.openUnderRoot(TENANT, second.run.id)).map((interrupt) => interrupt.kind)).toEqual(['resource']);
  });

  test('a result settles the usage it reports against the declared key', async () => {
    const rate: Omit<PolicySpec, 'pattern'> = { capacity: 10, refillAmount: 1, refillPeriodMs: 60_000 };
    const { w, gate } = limited({ [SLOT]: rate }, [callIt('c1'), { text: 'done' }]);
    const { run } = await w.runs.start({ tenantId: TENANT, definition: agent, input: { prompt: 'go' } });
    await settled(w, run.id);
    const [call] = await w.interrupts.openUnderRoot(TENANT, run.id);

    await w.interrupts.resolve(TENANT, call!.id, { outcome: 'success', output: 'hi', usage: { 'github:api': 4 } }, 'test');
    await settled(w, run.id);

    const settle = gate.log.find((entry) => entry.kind === 'settle' && SLOT in entry.amounts);
    expect(settle?.amounts[SLOT]).toBe(4);
    expect(gate.openReservations()).toBe(0);
  });

  test('usage for a key the tool never declared is refused', async () => {
    const { w } = limited({}, [callIt('c1'), { text: 'done' }]);
    const { run } = await w.runs.start({ tenantId: TENANT, definition: agent, input: { prompt: 'go' } });
    await settled(w, run.id);
    const [call] = await w.interrupts.openUnderRoot(TENANT, run.id);

    await expect(
      w.interrupts.resolve(TENANT, call!.id, { outcome: 'success', output: 'hi', usage: { 'stripe:api': 1 } }, 'test'),
    ).rejects.toBeInstanceOf(InvariantViolation);
  });

  test('a denied call never claims anything', async () => {
    const rate: Omit<PolicySpec, 'pattern'> = { capacity: 10, refillAmount: 1, refillPeriodMs: 60_000 };
    const { w, gate } = limited({ [SLOT]: rate }, [callIt('c1'), { text: 'fine' }]);
    const { run } = await w.runs.start({
      tenantId: TENANT,
      definition: { ...agent, approval: { mode: 'manual' } },
      input: { prompt: 'go' },
    });
    await settled(w, run.id);
    const approval = (await w.interrupts.openUnderRoot(TENANT, run.id)).find((interrupt) => interrupt.kind === 'approval');

    // Waiting on the approval, it holds nothing.
    expect(gate.available(SLOT)).toBe(10);

    await w.interrupts.resolve(TENANT, approval!.id, { approved: false, reason: 'no' }, 'test');
    await settled(w, run.id);

    expect(gate.log.some((entry) => entry.kind === 'take' && SLOT in entry.amounts)).toBe(false);
    expect(gate.available(SLOT)).toBe(10);
  });

  test('a declared key that is not a caller key is refused when the run starts', async () => {
    const { w } = limited({}, []);
    const bad = { ...agent, tools: [{ ...githubTool, resources: [{ key: 'llm::anthropic' }] }] };
    await expect(w.runs.start({ tenantId: TENANT, definition: bad, input: { prompt: 'go' } })).rejects.toBeInstanceOf(DefinitionInvalid);
  });
});

describe('approve before claiming', () => {
  const gatedAgent = { ...agent, approval: { mode: 'manual' as const } };
  const approvalsOf = async (w: ReturnType<typeof limited>['w'], runId: string) =>
    (await w.interrupts.openUnderRoot(TENANT, runId)).filter((interrupt) => interrupt.kind === 'approval');
  const toolCallsOf = async (w: ReturnType<typeof limited>['w'], runId: string) =>
    (await w.interrupts.openUnderRoot(TENANT, runId)).filter((interrupt) => interrupt.kind === 'tool_call');

  test('a call waiting on its approval holds nothing, so another call to the tool goes straight out', async () => {
    const { w, gate } = limited({ [SLOT]: oneAtATime }, [callIt('c1'), callIt('c2'), { text: 'done' }, { text: 'done' }]);
    const waiting = await w.runs.start({ tenantId: TENANT, definition: gatedAgent, input: { prompt: 'go' } });
    await settled(w, waiting.run.id);
    expect(gate.available(SLOT)).toBe(1);
    const [call] = await toolCallsOf(w, waiting.run.id);
    expect(call?.reservationId).toBeNull();
    // Recorded for its `tool.approved` step to ask for.
    expect(call?.heldClaims.map((claim) => claim.key)).toContain(SLOT);

    const other = await w.runs.start({ tenantId: TENANT, definition: agent, input: { prompt: 'go' } });
    await settled(w, other.run.id);
    expect((await w.interrupts.openUnderRoot(TENANT, other.run.id)).map((interrupt) => interrupt.kind)).toEqual(['tool_call']);
    expect(gate.available(SLOT)).toBe(0);
  });

  test('approved, a call claims its resources and only then goes out', async () => {
    const { w, gate } = limited({ [SLOT]: oneAtATime }, [callIt('c1'), { text: 'done' }]);
    const { run } = await w.runs.start({ tenantId: TENANT, definition: gatedAgent, input: { prompt: 'go' } });
    await settled(w, run.id);
    const [approval] = await approvalsOf(w, run.id);

    await w.interrupts.resolve(TENANT, approval!.id, { approved: true }, 'reviewer');
    // Approved, but not out until its step has claimed.
    expect((await toolCallsOf(w, run.id))[0]?.payload.awaitingApproval).toBe(true);
    await settled(w, run.id);

    const [call] = await toolCallsOf(w, run.id);
    expect(call?.payload.awaitingApproval).toBe(false);
    expect(call?.reservationId).not.toBeNull();
    expect(gate.available(SLOT)).toBe(0);

    await w.interrupts.resolve(TENANT, call!.id, { outcome: 'success', output: 'hi' }, 'test');
    expect((await settled(w, run.id)).status).toBe('completed');
    expect(gate.available(SLOT)).toBe(1);
  });

  test('approving several at once lets them out as the tool admits them, not all together', async () => {
    const both = { toolCalls: [callIt('c1').toolCalls[0]!, callIt('c2').toolCalls[0]!] };
    const { w } = limited({ [SLOT]: oneAtATime }, [both, { text: 'done' }]);
    const { run } = await w.runs.start({ tenantId: TENANT, definition: gatedAgent, input: { prompt: 'go' } });
    await settled(w, run.id);
    for (const approval of await approvalsOf(w, run.id)) await w.interrupts.resolve(TENANT, approval.id, { approved: true }, 'reviewer');
    await settled(w, run.id);

    const calls = await toolCallsOf(w, run.id);
    const out = calls.filter((call) => call.payload.awaitingApproval === false);
    expect(out).toHaveLength(1);
    expect((await w.interrupts.openUnderRoot(TENANT, run.id)).some((interrupt) => interrupt.kind === 'resource')).toBe(true);

    await w.interrupts.resolve(TENANT, out[0]!.id, { outcome: 'success', output: 'one' }, 'test');
    await settled(w, run.id);
    const next = (await toolCallsOf(w, run.id)).filter((call) => call.payload.awaitingApproval === false);
    expect(next).toHaveLength(1);
    expect(next[0]!.id).not.toBe(out[0]!.id);
  });

  test("in a turn with a gated call, the other call's share is its own", async () => {
    const plain = { ...readFileTool(), name: 'plain_read', resources: [{ key: 'github:api' }] };
    const turn = { toolCalls: [callIt('c1').toolCalls[0]!, { toolCallId: 'c2', toolName: 'plain_read', input: { path: 'b' } }] };
    const { w } = limited({ [SLOT]: { capacity: 2, refillAmount: 0, refillPeriodMs: 1_000, returnsOnRelease: true } }, [turn, { text: 'done' }]);
    const definition = { ...agent, tools: [githubTool, plain], approval: { mode: 'manual' as const, tools: ['read_file'] } };
    const { run } = await w.runs.start({ tenantId: TENANT, definition, input: { prompt: 'go' } });
    await settled(w, run.id);
    const calls = await toolCallsOf(w, run.id);
    const ran = calls.find((call) => call.payload.toolName === 'plain_read');
    expect(ran?.soleHolder).toBe(true);
    expect(ran?.reservationId).not.toBeNull();
    expect(calls.find((call) => call.payload.toolName === 'read_file')?.reservationId).toBeNull();
  });

  test('an approved sub-agent starts its child only once its resources are granted', async () => {
    const worker = { type: 'agent' as const, name: 'worker', resources: [{ key: 'github:api' }], agent: { name: 'worker', model: 'cheap' } };
    const { w, gate } = limited({ [SLOT]: oneAtATime }, [
      { toolCalls: [{ toolCallId: 'c1', toolName: 'worker', input: { prompt: 'look' } }] },
      { text: 'found it' },
      { text: 'done' },
    ]);
    const { run } = await w.runs.start({ tenantId: TENANT, definition: { ...agent, tools: [worker], approval: { mode: 'manual' } }, input: { prompt: 'go' } });
    await settled(w, run.id);
    expect(gate.available(SLOT)).toBe(1);
    const [approval] = await approvalsOf(w, run.id);

    await w.interrupts.resolve(TENANT, approval!.id, { approved: true }, 'reviewer');
    const subRun = (await w.interrupts.openUnderRoot(TENANT, run.id)).find((interrupt) => interrupt.kind === 'sub_run');
    expect(subRun?.payload.awaitingAdmission).toBe(true);
    expect(await w.store.listChildRuns(run.id)).toHaveLength(0);

    const done = await settled(w, run.id);
    expect(await w.store.listChildRuns(run.id)).toHaveLength(1);
    expect(done.status).toBe('completed');
    expect(gate.available(SLOT)).toBe(1);
  });

  test("a workflow tool node behind an approval claims its node's resources once approved", async () => {
    const JOBS = `${TENANT}::jobs:nightly`;
    const { w, gate } = limited({ [JOBS]: oneAtATime }, []);
    const definition: WorkflowDefinition = {
      kind: 'workflow',
      schemaVersion: 1,
      name: 'gated-flow',
      inputSchema: { type: 'object' },
      nodes: [{ id: 'read', type: 'tool', tool: readFileTool(), args: { path: 'a' }, policy: { approval: 'manual', resources: [{ key: 'jobs:nightly' }] } }],
      output: { $expr: 'nodes.read.output' },
    };
    const { run } = await w.runs.start({ tenantId: TENANT, definition, input: {} });
    await settled(w, run.id);
    expect(gate.available(JOBS)).toBe(1);
    const [approval] = await approvalsOf(w, run.id);

    await w.interrupts.resolve(TENANT, approval!.id, { approved: true }, 'reviewer');
    await settled(w, run.id);
    const [call] = await toolCallsOf(w, run.id);
    expect(call?.payload.awaitingApproval).toBe(false);
    expect(gate.available(JOBS)).toBe(0);

    await w.interrupts.resolve(TENANT, call!.id, { outcome: 'success', output: 'contents' }, 'test');
    const done = await settled(w, run.id);
    expect(done.status).toBe('completed');
    expect(done.output).toBe('contents');
    expect(gate.available(JOBS)).toBe(1);
  });
});

describe('lapsed reservations', () => {
  test('the sweeper renews a slot a tool call still holds, expires one nobody holds, and the queue gets it', async () => {
    const { w, gate } = limited({ [SLOT]: oneAtATime }, [callIt('c1'), { text: 'done' }]);
    // A pod took the slot and died before its step could settle it.
    const orphan = await gate.acquire({
      run: { tenantId: TENANT } as never,
      frame: { id: 'frm_dead', attempt: 1, kind: 'tool.dispatch' } as never,
      claims: [{ key: SLOT, meter: 'github:api', estimate: 1 }],
    });
    expect(orphan.outcome).toBe('granted');

    const { run } = await w.runs.start({ tenantId: TENANT, definition: agent, input: { prompt: 'go' } });
    await settled(w, run.id);
    expect((await w.interrupts.openUnderRoot(TENANT, run.id)).map((interrupt) => interrupt.kind)).toEqual(['resource']);

    w.clock.advance(11 * 60_000);
    const swept = await w.sweeper.sweep();
    expect(swept).toMatchObject({ lapsedReservations: 1, renewedReservations: 0 });
    await settled(w, run.id);
    const [call] = await w.interrupts.openUnderRoot(TENANT, run.id);
    expect(call?.kind).toBe('tool_call');

    // Its result is a long time coming, which is allowed: the slot is renewed, not taken back.
    w.clock.advance(11 * 60_000);
    expect(await w.sweeper.sweep()).toMatchObject({ lapsedReservations: 0, renewedReservations: 1 });
    expect(gate.available(SLOT)).toBe(0);

    await w.interrupts.resolve(TENANT, call!.id, { outcome: 'success', output: 'hi' }, 'test');
    await settled(w, run.id);
    expect(gate.available(SLOT)).toBe(1);
    expect(gate.openReservations()).toBe(0);
  });
});

describe('workflow resources', () => {
  const JOBS = `${TENANT}::jobs:nightly`;
  const nightly: WorkflowDefinition = {
    kind: 'workflow',
    schemaVersion: 1,
    name: 'nightly',
    inputSchema: { type: 'object' },
    resources: [{ key: 'jobs:nightly' }],
    nodes: [{ id: 'read', type: 'tool', tool: readFileTool(), args: { path: 'a' } }],
    output: { $expr: 'nodes.read.output' },
  };

  test('a workflow holds its own claim for its whole life; the next run starts when it ends', async () => {
    const { w, gate } = limited({ [JOBS]: oneAtATime }, []);
    const first = await w.runs.start({ tenantId: TENANT, definition: nightly, input: {} });
    await settled(w, first.run.id);
    const second = await w.runs.start({ tenantId: TENANT, definition: nightly, input: {} });
    await settled(w, second.run.id);

    expect((await w.interrupts.openUnderRoot(TENANT, second.run.id)).map((interrupt) => interrupt.kind)).toEqual(['resource']);

    const [call] = await w.interrupts.openUnderRoot(TENANT, first.run.id);
    await w.interrupts.resolve(TENANT, call!.id, { outcome: 'success', output: 'ok' }, 'test');
    expect((await settled(w, first.run.id)).status).toBe('completed');

    await settled(w, second.run.id);
    expect((await w.interrupts.openUnderRoot(TENANT, second.run.id)).map((interrupt) => interrupt.kind)).toEqual(['tool_call']);
    // The run's own claim, and the outstanding call's on its tool key.
    expect(gate.openReservations()).toBe(2);
  });
});

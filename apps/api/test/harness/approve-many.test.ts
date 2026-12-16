import { describe, expect, test } from 'bun:test';
import { InvariantViolation, NotFound } from '../../src/kernel/index.js';
import { InterruptsController } from '../../src/harness/interface/interrupts.controller.js';
import { MemoryResourceGate } from '../../src/harness/infrastructure/memory/memory-resource-gate.js';
import { TENANT, readFileTool, settled, world, type World } from './support.js';

/** One answer for many approvals: the ones a person picked, or all of a run's. */
const calls = (...ids: string[]) => ({ toolCalls: ids.map((id) => ({ toolCallId: id, toolName: 'read_file', input: { path: id } })) });
const manual = { kind: 'agent' as const, name: 'agent', model: 'primary', tools: [readFileTool()], approval: { mode: 'manual' as const } };
const caller = { kind: 'tenant', tenantId: { value: TENANT }, keyMode: 'live', apiKeyPrefix: 'ck_test', scopes: [] } as never;

const open = async (w: World, runId: string, kind: string) => (await w.interrupts.openUnderRoot(TENANT, runId)).filter((interrupt) => interrupt.kind === kind);

describe('approving many at once', () => {
  test('the picked approvals are answered, and only those', async () => {
    const w = world([calls('c1', 'c2', 'c3'), { text: 'done' }]);
    const { run } = await w.runs.start({ tenantId: TENANT, definition: manual, input: { prompt: 'go' } });
    await settled(w, run.id);
    const approvals = await open(w, run.id, 'approval');
    const [first, second, third] = approvals;

    const { results } = await new InterruptsController(w.interrupts).approveMany(caller, { ids: [first!.id, second!.id], approved: true });
    expect(results.map((result) => [result.id, result.applied, result.toolName])).toEqual([
      [first!.id, true, 'read_file'],
      [second!.id, true, 'read_file'],
    ]);
    await settled(w, run.id);
    expect((await open(w, run.id, 'approval')).map((approval) => approval.id)).toEqual([third!.id]);
    expect((await open(w, run.id, 'tool_call')).filter((call) => call.payload.awaitingApproval === false)).toHaveLength(2);
  });

  test('a denial for many tells the model each was refused', async () => {
    const w = world([calls('c1', 'c2'), { text: 'fine' }]);
    const { run } = await w.runs.start({ tenantId: TENANT, definition: manual, input: { prompt: 'go' } });
    await settled(w, run.id);

    await w.interrupts.resolveApprovals(TENANT, { kind: 'run', runId: run.id }, { approved: false, reason: 'not today' }, 'reviewer');
    const done = await settled(w, run.id);
    expect(done.status).toBe('completed');
    const denied = (await w.transcript.messages(done.conversationId!)).flatMap((message) => message.parts).filter((part) => (part as { state?: string }).state === 'output-denied');
    expect(denied).toHaveLength(2);
  });

  test("a run's whole tree, narrowed to some tools; one already answered comes back not applied", async () => {
    const other = { ...readFileTool(), name: 'write_file' };
    const turn = { toolCalls: [{ toolCallId: 'c1', toolName: 'read_file', input: { path: 'a' } }, { toolCallId: 'c2', toolName: 'write_file', input: { path: 'b' } }] };
    const w = world([turn, { text: 'done' }]);
    const { run } = await w.runs.start({ tenantId: TENANT, definition: { ...manual, tools: [readFileTool(), other] }, input: { prompt: 'go' } });
    await settled(w, run.id);

    const reads = await w.interrupts.resolveApprovals(TENANT, { kind: 'run', runId: run.id, tools: ['read_file'] }, { approved: true }, 'reviewer');
    expect(reads.map(({ interrupt }) => interrupt.payload.toolName)).toEqual(['read_file']);
    expect((await open(w, run.id, 'approval')).map((approval) => approval.payload.toolName)).toEqual(['write_file']);

    const again = await w.interrupts.resolveApprovals(TENANT, { kind: 'ids', ids: [reads[0]!.interrupt.id] }, { approved: true }, 'reviewer');
    expect(again.map(({ applied }) => applied)).toEqual([false]);
  });

  test('approved together, calls still go out at their tool’s pace', async () => {
    const SLOT = `${TENANT}::github:api`;
    const githubTool = { ...readFileTool(), resources: [{ key: 'github:api' }] };
    const w = world([calls('c1', 'c2'), { text: 'done' }], {
      gate: (clock) => new MemoryResourceGate(clock, { [SLOT]: { capacity: 1, refillAmount: 0, refillPeriodMs: 1_000, returnsOnRelease: true } }),
    });
    const { run } = await w.runs.start({ tenantId: TENANT, definition: { ...manual, tools: [githubTool] }, input: { prompt: 'go' } });
    await settled(w, run.id);

    await w.interrupts.resolveApprovals(TENANT, { kind: 'run', runId: run.id }, { approved: true }, 'reviewer');
    await settled(w, run.id);
    expect((await open(w, run.id, 'tool_call')).filter((call) => call.payload.awaitingApproval === false)).toHaveLength(1);
    expect((await open(w, run.id, 'resource')).length).toBeGreaterThan(0);
  });

  test('an unknown id, or one that is not an approval, answers nothing', async () => {
    const w = world([calls('c1', 'c2'), { text: 'done' }]);
    const { run } = await w.runs.start({ tenantId: TENANT, definition: manual, input: { prompt: 'go' } });
    await settled(w, run.id);
    const [approval] = await open(w, run.id, 'approval');
    const [toolCall] = await open(w, run.id, 'tool_call');

    await expect(w.interrupts.resolveApprovals(TENANT, { kind: 'ids', ids: [approval!.id, 'int_nope'] }, { approved: true }, 'r')).rejects.toBeInstanceOf(NotFound);
    await expect(w.interrupts.resolveApprovals(TENANT, { kind: 'ids', ids: [approval!.id, toolCall!.id] }, { approved: true }, 'r')).rejects.toBeInstanceOf(InvariantViolation);
    expect(await open(w, run.id, 'approval')).toHaveLength(2);
  });

  test('the body says ids or a run, and an answer', async () => {
    const w = world();
    const controller = new InterruptsController(w.interrupts);
    await expect(controller.approveMany(caller, { ids: ['int_a'] } as never)).rejects.toBeInstanceOf(InvariantViolation);
    await expect(controller.approveMany(caller, { approved: true })).rejects.toBeInstanceOf(InvariantViolation);
    await expect(controller.approveMany(caller, { ids: ['int_a'], runId: 'run_a', approved: true })).rejects.toBeInstanceOf(InvariantViolation);
    await expect(controller.approveMany(caller, { ids: [], approved: true })).rejects.toBeInstanceOf(InvariantViolation);
    await expect(controller.approveMany(caller, { ids: ['int_a'], tools: ['x'], approved: true })).rejects.toBeInstanceOf(InvariantViolation);
  });
});

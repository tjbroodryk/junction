import { describe, expect, test } from 'bun:test';
import type { RunEvent, VercelChatBody, WorkflowDefinition } from '@junction/shared/v1';
import type { Response } from 'express';
import { InvariantViolation } from '../../src/kernel/index.js';
import { APPROVED_BY_OVERRIDE, approvalOverrideProblem, requiresApproval } from '../../src/harness/domain/approval.js';
import { RunEventReader } from '../../src/harness/interface/run-event.reader.js';
import { VercelController } from '../../src/harness/interface/vercel.controller.js';
import { TENANT, readFileTool, settled, world, type World } from './support.js';

/**
 * Which tools ask first, changed while runs go on: an override on a run's
 * tree or on its conversation, over what the definitions say.
 */
const call = (id: string) => ({ toolCalls: [{ toolCallId: id, toolName: 'read_file', input: { path: id } }] });
const manual = { kind: 'agent' as const, name: 'agent', model: 'primary', tools: [readFileTool()], approval: { mode: 'manual' as const } };
const auto = { kind: 'agent' as const, name: 'agent', model: 'primary', tools: [readFileTool()] };

const open = async (w: World, runId: string, kind: string) => (await w.interrupts.openUnderRoot(TENANT, runId)).filter((interrupt) => interrupt.kind === kind);
const lease = (w: World, queue: string) => w.toolHandOuts.lease({ tenantId: TENANT, queues: [queue], tools: null, max: 10, leaseMs: 60_000 });

describe('the resolver', () => {
  test('a run override beats its conversation, which beats the definition, and a name beats "*"', () => {
    const policy = { mode: 'manual' as const };
    expect(requiresApproval(policy, 'search', { run: { allow: '*' } })).toBe(false);
    expect(requiresApproval(policy, 'search', { conversation: { allow: ['search'] } })).toBe(false);
    expect(requiresApproval(policy, 'send_email', { conversation: { allow: ['search'] } })).toBe(true);
    expect(requiresApproval(undefined, 'search', { run: { require: '*' } })).toBe(true);
    expect(requiresApproval(undefined, 'send_email', { run: { allow: '*' }, conversation: { require: ['send_email'] } })).toBe(false);
    expect(requiresApproval(policy, 'delete', { run: { allow: '*', require: ['delete'] } })).toBe(true);
    expect(requiresApproval(undefined, 'search', null)).toBe(false);
  });

  test('a name in both lists, "*" in both, or something else is refused', () => {
    expect(approvalOverrideProblem({ allow: ['a'], require: ['a'] })).toContain('both');
    expect(approvalOverrideProblem({ allow: '*', require: '*' })).toContain('both');
    expect(approvalOverrideProblem({ allow: 'all' })).not.toBeNull();
    expect(approvalOverrideProblem({ allow: '*', always: true })).toContain('always');
    expect(approvalOverrideProblem({ allow: '*', require: ['delete'] })).toBeNull();
  });
});

describe('a run override', () => {
  test('"approve all" clears the approval waiting, and the next call does not ask', async () => {
    const w = world([call('c1'), call('c2'), { text: 'done' }]);
    const { run } = await w.runs.start({ tenantId: TENANT, definition: manual, input: { prompt: 'go' } });
    await settled(w, run.id);
    const [waiting] = await open(w, run.id, 'approval');

    const result = await w.approvals.setForRun(TENANT, run.id, { allow: '*' });
    expect(result.approved).toEqual([waiting!.id]);
    expect((await w.store.getInterrupt(waiting!.id))?.resolvedBy).toBe(APPROVED_BY_OVERRIDE);
    await settled(w, run.id);

    const [first] = await open(w, run.id, 'tool_call');
    await w.interrupts.resolve(TENANT, first!.id, { outcome: 'success', output: 'one' }, 'test');
    await settled(w, run.id);
    expect(await open(w, run.id, 'approval')).toHaveLength(0);
    const [second] = await open(w, run.id, 'tool_call');
    expect(second?.payload.toolCallId).toBe('c2');
    expect(second?.payload.awaitingApproval).toBe(false);
  });

  test('"ask me first" turns approval on for a definition that had none', async () => {
    const w = world([call('c1'), call('c2'), { text: 'done' }]);
    const { run } = await w.runs.start({ tenantId: TENANT, definition: auto, input: { prompt: 'go' } });
    await settled(w, run.id);
    const [first] = await open(w, run.id, 'tool_call');
    expect(first?.payload.awaitingApproval).toBe(false);

    await w.approvals.setForRun(TENANT, run.id, { require: ['read_file'] });
    await w.interrupts.resolve(TENANT, first!.id, { outcome: 'success', output: 'one' }, 'test');
    await settled(w, run.id);
    const [approval] = await open(w, run.id, 'approval');
    expect(approval?.payload.toolCallId).toBe('c2');
  });

  test('cleared, later calls go back to the definition; what was approved stays approved', async () => {
    const w = world([call('c1'), call('c2'), { text: 'done' }]);
    const { run } = await w.runs.start({ tenantId: TENANT, definition: manual, input: { prompt: 'go' } });
    await settled(w, run.id);
    await w.approvals.setForRun(TENANT, run.id, { allow: '*' });
    await settled(w, run.id);
    const [first] = await open(w, run.id, 'tool_call');

    const cleared = await w.approvals.setForRun(TENANT, run.id, null);
    expect(cleared.approvals).toBeNull();
    expect((await open(w, run.id, 'tool_call'))[0]?.payload.awaitingApproval).toBe(false);
    await w.interrupts.resolve(TENANT, first!.id, { outcome: 'success', output: 'one' }, 'test');
    await settled(w, run.id);
    expect((await open(w, run.id, 'approval'))[0]?.payload.toolCallId).toBe('c2');
  });

  test("set on a sub-agent's run, it is its root's, and covers the sub-agent's calls", async () => {
    const worker = { type: 'agent' as const, name: 'worker', agent: { name: 'worker', model: 'cheap', tools: [readFileTool()], approval: { mode: 'manual' as const } } };
    const w = world([{ toolCalls: [{ toolCallId: 'w1', toolName: 'worker', input: { prompt: 'look' } }] }, call('c1'), { text: 'found' }, { text: 'done' }]);
    const { run } = await w.runs.start({ tenantId: TENANT, definition: { kind: 'agent', name: 'boss', model: 'primary', tools: [worker] }, input: { prompt: 'go' } });
    await settled(w, run.id);
    const [child] = await w.store.listChildRuns(run.id);
    const [approval] = await open(w, run.id, 'approval');
    expect(approval?.runId).toBe(child!.id);

    const result = await w.approvals.setForRun(TENANT, child!.id, { allow: ['read_file'] });
    expect(result.rootRunId).toBe(run.id);
    expect(result.approved).toEqual([approval!.id]);
    expect((await w.store.getRun(child!.id))?.approvals).toEqual({ run: { allow: ['read_file'] } });
  });

  test("a sub-agent started after it is set starts under it", async () => {
    const worker = { type: 'agent' as const, name: 'worker', agent: { name: 'worker', model: 'cheap', tools: [readFileTool()], approval: { mode: 'manual' as const } } };
    const w = world([{ toolCalls: [{ toolCallId: 'w1', toolName: 'worker', input: { prompt: 'look' } }] }, call('c1'), { text: 'found' }, { text: 'done' }]);
    const parent = { kind: 'agent' as const, name: 'boss', model: 'primary', tools: [worker], approval: { mode: 'manual' as const, tools: ['worker'] } };
    const { run } = await w.runs.start({ tenantId: TENANT, definition: parent, input: { prompt: 'go' } });
    await settled(w, run.id);
    // Waiting on the approval to start the worker: no child yet.
    expect(await w.store.listChildRuns(run.id)).toHaveLength(0);

    await w.approvals.setForRun(TENANT, run.id, { allow: '*' });
    await settled(w, run.id);
    const [child] = await w.store.listChildRuns(run.id);
    expect(child?.approvals).toEqual({ run: { allow: '*' } });
    // The worker's own manual approval never asked.
    expect((await open(w, run.id, 'tool_call'))[0]?.payload.awaitingApproval).toBe(false);
  });

  test('a workflow tool node behind an approval is cleared by its run', async () => {
    const w = world();
    const definition: WorkflowDefinition = {
      kind: 'workflow',
      schemaVersion: 1,
      name: 'gated-flow',
      inputSchema: { type: 'object' },
      nodes: [{ id: 'read', type: 'tool', tool: readFileTool(), args: { path: 'a' }, policy: { approval: 'manual' } }],
      output: { $expr: 'nodes.read.output' },
    };
    const { run } = await w.runs.start({ tenantId: TENANT, definition, input: {} });
    await settled(w, run.id);
    expect(await open(w, run.id, 'approval')).toHaveLength(1);

    await w.approvals.setForRun(TENANT, run.id, { allow: '*' });
    await settled(w, run.id);
    const [toolCall] = await open(w, run.id, 'tool_call');
    expect(toolCall?.payload.awaitingApproval).toBe(false);
    await w.interrupts.resolve(TENANT, toolCall!.id, { outcome: 'success', output: 'contents' }, 'test');
    expect((await settled(w, run.id)).output).toBe('contents');
  });

  test('a bad override is refused before anything changes', async () => {
    const w = world([call('c1'), { text: 'done' }]);
    const { run } = await w.runs.start({ tenantId: TENANT, definition: manual, input: { prompt: 'go' } });
    await settled(w, run.id);
    await expect(w.approvals.setForRun(TENANT, run.id, { allow: ['read_file'], require: ['read_file'] })).rejects.toBeInstanceOf(InvariantViolation);
    expect((await w.store.getRun(run.id))?.approvals).toBeNull();
  });
});

describe('a conversation override', () => {
  test('kept for the runs after, and a run override still wins over it', async () => {
    const w = world([call('c1'), { text: 'done' }, call('c2'), { text: 'done' }]);
    const { id: conversationId } = await w.transcript.createConversation({ tenantId: TENANT });
    await w.approvals.setForConversation(TENANT, conversationId, { allow: ['read_file'] });

    const first = await w.runs.start({ tenantId: TENANT, definition: manual, conversationId, input: { prompt: 'go' } });
    await settled(w, first.run.id);
    expect(first.run.approvals).toEqual({ conversation: { allow: ['read_file'] } });
    expect(await open(w, first.run.id, 'approval')).toHaveLength(0);
    const [answered] = await open(w, first.run.id, 'tool_call');
    await w.interrupts.resolve(TENANT, answered!.id, { outcome: 'success', output: 'one' }, 'test');
    await settled(w, first.run.id);

    const second = await w.runs.start({ tenantId: TENANT, definition: manual, conversationId, input: { prompt: 'again' }, approvals: { require: ['read_file'] } });
    await settled(w, second.run.id);
    expect(await open(w, second.run.id, 'approval')).toHaveLength(1);
  });

  test('set while a run is on it, it reaches that run', async () => {
    const w = world([call('c1'), { text: 'done' }]);
    const { id: conversationId } = await w.transcript.createConversation({ tenantId: TENANT });
    const { run } = await w.runs.start({ tenantId: TENANT, definition: manual, conversationId, input: { prompt: 'go' } });
    await settled(w, run.id);
    const [approval] = await open(w, run.id, 'approval');

    const result = await w.approvals.setForConversation(TENANT, conversationId, { allow: '*' });
    expect(result.approved).toEqual([approval!.id]);
    expect((await w.store.getRun(run.id))?.approvals).toEqual({ conversation: { allow: '*' } });
  });
});

describe('a click that races a dispatch', () => {
  test('"require" set as the call is written puts it behind an approval, holding nothing', async () => {
    const w = world([call('c1'), { text: 'done' }]);
    const offering = w.store.openInterruptsOffering.bind(w.store);
    // Lands after the step read its run, before its call is written.
    w.store.openInterruptsOffering = async (inputs) => {
      await w.store.setTreeApprovals(inputs[0]!.rootRunId, 'run', { require: ['read_file'] });
      return offering(inputs);
    };
    const { run } = await w.runs.start({ tenantId: TENANT, definition: auto, input: { prompt: 'go' } });
    await settled(w, run.id);

    const [toolCall] = await open(w, run.id, 'tool_call');
    expect(toolCall?.payload.awaitingApproval).toBe(true);
    expect(toolCall?.reservationId).toBeNull();
    expect(await open(w, run.id, 'approval')).toHaveLength(1);
  });

  test('"allow" that missed the approval is applied the next time the run moves', async () => {
    const w = world([call('c1'), { text: 'done' }]);
    const { run } = await w.runs.start({ tenantId: TENANT, definition: manual, input: { prompt: 'go' } });
    await settled(w, run.id);
    const [approval] = await open(w, run.id, 'approval');

    // Written to the run, but nothing approved: as if the click's own pass had run before the approval opened.
    await w.store.setTreeApprovals(run.id, 'run', { allow: '*' });
    await w.scheduler.wake(run.id);
    await settled(w, run.id);
    expect((await w.store.getInterrupt(approval!.id))?.resolvedBy).toBe(APPROVED_BY_OVERRIDE);
    expect((await open(w, run.id, 'tool_call'))[0]?.payload.awaitingApproval).toBe(false);
  });

  test('"require" takes back a queued call no worker has yet', async () => {
    const w = world([call('c1'), { text: 'done' }]);
    const { run } = await w.runs.start({ tenantId: TENANT, definition: auto, input: { prompt: 'go' }, toolQueue: 'files' });
    await settled(w, run.id);

    await w.approvals.setForRun(TENANT, run.id, { require: ['read_file'] });
    expect(await lease(w, 'files')).toHaveLength(0);
    const [approval] = await open(w, run.id, 'approval');
    expect(approval).toBeDefined();

    await w.interrupts.resolve(TENANT, approval!.id, { approved: true }, 'reviewer');
    await settled(w, run.id);
    expect(await lease(w, 'files')).toHaveLength(1);
  });

  test('a call a worker already has is left to finish', async () => {
    const w = world([call('c1'), { text: 'done' }]);
    const { run } = await w.runs.start({ tenantId: TENANT, definition: auto, input: { prompt: 'go' }, toolQueue: 'files' });
    await settled(w, run.id);
    const [work] = await lease(w, 'files');

    await w.approvals.setForRun(TENANT, run.id, { require: ['read_file'] });
    expect(await open(w, run.id, 'approval')).toHaveLength(0);
    await w.interrupts.resolve(TENANT, work!.interrupt.id, { outcome: 'success', output: 'ok' }, 'worker');
    expect((await settled(w, run.id)).status).toBe('completed');
  });
});

describe('who hears of it', () => {
  test('an attached reader gets an `approvals` event', async () => {
    const w = world([call('c1'), { text: 'done' }]);
    const { run } = await w.runs.start({ tenantId: TENANT, definition: manual, input: { prompt: 'go' } });
    await settled(w, run.id);
    await w.approvals.setForRun(TENANT, run.id, { allow: ['read_file'] });

    const controller = new AbortController();
    const seen: RunEvent[] = [];
    for await (const event of new RunEventReader(w.store, w.turns, w.signals).follow(run.id, { signal: controller.signal })) {
      seen.push(event.chunk as RunEvent);
      if ((event.chunk as RunEvent).type === 'ready') break;
    }
    controller.abort();
    expect(seen).toContainEqual({ type: 'approvals', runId: run.id, approvals: { run: { allow: ['read_file'] } } });
  });

  test("a chat's `approvals.conversation` is kept for the next message; `approvals.run` is that message's alone", async () => {
    const w = world([call('c1'), call('c2')]);
    const chat = async (body: VercelChatBody) => {
      const controller = new VercelController(w.chats, w.runs, new RunEventReader(w.store, w.turns, w.signals));
      const res = { destroyed: false, writableEnded: false, on: () => res, status: () => res, setHeader: () => undefined, flushHeaders: () => undefined, write: () => true, end: () => (res.writableEnded = true) };
      await Promise.all([controller.chat({ tenantId: { value: TENANT } } as never, body, res as unknown as Response), w.scheduler.settle()]);
    };
    const agent = { name: 'chat', model: 'primary', tools: [readFileTool()], compaction: 'off' as const, approval: { mode: 'manual' as const } };
    await chat({ id: 'chat-a', agent, messages: [{ id: 'u1', role: 'user', parts: [{ type: 'text', text: 'go' }] }], approvals: { conversation: { allow: ['read_file'] }, run: { require: '*' } } });

    const conversationId = (await w.transcript.conversationIdFor(TENANT, 'chat-a'))!;
    expect(await w.approvals.forConversation(TENANT, conversationId)).toEqual({ allow: ['read_file'] });
    const [first] = await w.store.listRunsForConversation(conversationId);
    expect(first?.approvals).toEqual({ run: { require: '*' }, conversation: { allow: ['read_file'] } });
    // The run's own `require` wins over the conversation's `allow`.
    expect(await open(w, first!.id, 'approval')).toHaveLength(1);
  });
});

import { describe, expect, test } from 'bun:test';
import { isToolUIPart } from 'ai';
import { TENANT, readFileTool, settled, stepFrames, tickTo, world } from './support.js';

describe('the agent loop', () => {
  test('a plain answer completes in one turn and records one frame', async () => {
    const w = world([{ text: 'hello there' }]);
    const { run } = await w.runs.start({
      tenantId: TENANT,
      definition: { kind: 'agent', name: 'agent', model: 'primary' },
      input: { prompt: 'hi' },
    });

    const done = await settled(w, run.id);
    expect(done.status).toBe('completed');
    expect((done.output as { text: string }).text).toBe('hello there ');
    expect(done.turnsCompleted).toBe(1);

    const frames = await stepFrames(w, run.id);
    expect(frames.map((f) => [f.key, f.status])).toEqual([['turn:1', 'completed']]);

    const messages = await w.transcript.messages(done.conversationId as string);
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant']);
  });

  test('a tool call parks the run on a tool_call interrupt until the caller answers', async () => {
    const w = world([
      { toolCalls: [{ toolCallId: 'c1', toolName: 'read_file', input: { path: 'a.ts' } }] },
      { text: 'the file says hi' },
    ]);
    const { run } = await w.runs.start({
      tenantId: TENANT,
      definition: { kind: 'agent', name: 'agent', model: 'primary', tools: [readFileTool()] },
      input: { prompt: 'read a.ts' },
    });

    const waiting = await settled(w, run.id);
    expect(waiting.status).toBe('waiting');
    const open = await w.interrupts.openUnderRoot(TENANT, run.id);
    expect(open).toHaveLength(1);
    expect(open[0]?.kind).toBe('tool_call');
    expect(open[0]?.payload.toolCallId).toBe('c1');
    // Nothing is live while it waits: no lease, no frame running.
    expect(waiting.leaseUntil).toBeNull();
    expect((await stepFrames(w, run.id)).every((f) => f.status === 'completed')).toBe(true);

    await w.interrupts.resolve(TENANT, open[0]!.id, { outcome: 'success', output: { content: 'hi' } }, 'test');
    const done = await settled(w, run.id);
    expect(done.status).toBe('completed');
    expect(done.turnsCompleted).toBe(2);

    // The second turn saw the tool result in the transcript.
    const second = w.model.requests[1]!;
    const assistant = second.messages.find((m) => m.role === 'assistant')!;
    const part = assistant.parts.find(isToolUIPart) as { state: string; output: unknown };
    expect(part.state).toBe('output-available');
    expect(part.output).toEqual({ content: 'hi' });
  });

  test('posting the same tool result twice applies once', async () => {
    const w = world([
      { toolCalls: [{ toolCallId: 'c1', toolName: 'read_file', input: { path: 'a.ts' } }] },
      { text: 'done' },
    ]);
    const { run } = await w.runs.start({
      tenantId: TENANT,
      definition: { kind: 'agent', name: 'agent', model: 'primary', tools: [readFileTool()] },
      input: { prompt: 'go' },
    });
    await settled(w, run.id);
    const [open] = await w.interrupts.openUnderRoot(TENANT, run.id);

    const first = await w.interrupts.resolve(TENANT, open!.id, { outcome: 'success', output: 1 }, 'a');
    const second = await w.interrupts.resolve(TENANT, open!.id, { outcome: 'success', output: 2 }, 'b');
    expect(first.applied).toBe(true);
    expect(second.applied).toBe(false);

    const done = await settled(w, run.id);
    expect(done.status).toBe('completed');
    expect(w.model.requests).toHaveLength(2);
  });

  test('an unknown tool or a bad input is answered to the model without an interrupt', async () => {
    const w = world([
      {
        toolCalls: [
          { toolCallId: 'c1', toolName: 'nope', input: {} },
          { toolCallId: 'c2', toolName: 'read_file', input: { path: 42 } },
        ],
      },
      { text: 'sorry' },
    ]);
    const { run } = await w.runs.start({
      tenantId: TENANT,
      definition: { kind: 'agent', name: 'agent', model: 'primary', tools: [readFileTool()] },
      input: { prompt: 'go' },
    });
    const done = await settled(w, run.id);
    expect(done.status).toBe('completed');
    expect(await w.interrupts.openUnderRoot(TENANT, run.id)).toHaveLength(0);

    const second = w.model.requests[1]!;
    const assistant = second.messages.find((m) => m.role === 'assistant')!;
    const errors = assistant.parts.filter((p) => (p as { state?: string }).state === 'output-error') as { errorText: string }[];
    expect(errors).toHaveLength(2);
    expect(errors[0]?.errorText).toContain('Unknown tool');
    expect(errors[1]?.errorText).toContain('expected string');
  });

  test('manual approval gates the tool call and a denial reaches the model', async () => {
    const w = world([
      { toolCalls: [{ toolCallId: 'c1', toolName: 'read_file', input: { path: 'x' } }] },
      { text: 'ok, not reading it' },
    ]);
    const { run } = await w.runs.start({
      tenantId: TENANT,
      definition: { kind: 'agent', name: 'agent', model: 'primary', tools: [readFileTool()], approval: { mode: 'manual' } },
      input: { prompt: 'go' },
    });
    await settled(w, run.id);

    const open = await w.interrupts.openUnderRoot(TENANT, run.id);
    expect(open.map((i) => i.kind).sort()).toEqual(['approval', 'tool_call']);
    const toolCall = open.find((i) => i.kind === 'tool_call')!;
    const approval = open.find((i) => i.kind === 'approval')!;

    // Completing before approval is refused.
    await expect(w.interrupts.resolve(TENANT, toolCall.id, { outcome: 'success', output: 1 }, 't')).rejects.toThrow(/awaiting approval/);

    await w.interrupts.resolve(TENANT, approval.id, { approved: false, reason: 'not today' }, 'reviewer');
    const done = await settled(w, run.id);
    expect(done.status).toBe('completed');

    const second = w.model.requests[1]!;
    const part = second.messages.find((m) => m.role === 'assistant')!.parts.find(isToolUIPart) as { state: string };
    expect(part.state).toBe('output-denied');
  });

  test('an approval clears the tool call for the caller', async () => {
    const w = world([
      { toolCalls: [{ toolCallId: 'c1', toolName: 'read_file', input: { path: 'x' } }] },
      { text: 'read it' },
    ]);
    const { run } = await w.runs.start({
      tenantId: TENANT,
      definition: { kind: 'agent', name: 'agent', model: 'primary', tools: [readFileTool()], approval: { mode: 'manual', tools: ['read_file'] } },
      input: { prompt: 'go' },
    });
    await settled(w, run.id);
    const open = await w.interrupts.openUnderRoot(TENANT, run.id);
    const approval = open.find((i) => i.kind === 'approval')!;
    await w.interrupts.resolve(TENANT, approval.id, { approved: true }, 'reviewer');

    const still = await settled(w, run.id);
    expect(still.status).toBe('waiting');
    const [toolCall] = await w.interrupts.openUnderRoot(TENANT, run.id);
    expect(toolCall?.kind).toBe('tool_call');
    expect(toolCall?.payload.awaitingApproval).toBe(false);

    await w.interrupts.resolve(TENANT, toolCall!.id, { outcome: 'success', output: 'x' }, 'caller');
    expect((await settled(w, run.id)).status).toBe('completed');
  });

  test('a sub-agent runs as a child run and its answer becomes the tool result', async () => {
    const w = world([
      // parent turn 1: delegate
      { toolCalls: [{ toolCallId: 'c1', toolName: 'researcher', input: { prompt: 'find x' } }] },
      // child turn 1
      { text: 'x is 42' },
      // parent turn 2
      { text: 'the researcher says x is 42' },
    ]);
    const { run } = await w.runs.start({
      tenantId: TENANT,
      definition: {
        kind: 'agent',
        name: 'agent',
        model: 'primary',
        tools: [{ type: 'agent', name: 'researcher', agent: { name: 'researcher', model: 'cheap' } }],
      },
      input: { prompt: 'what is x' },
    });

    const done = await settled(w, run.id);
    expect(done.status).toBe('completed');
    expect((done.output as { text: string }).text).toContain('42');

    const children = await w.store.listChildRuns(run.id);
    expect(children).toHaveLength(1);
    expect(children[0]?.status).toBe('completed');
    expect(children[0]?.rootRunId).toBe(run.id);
    expect(children[0]?.depth).toBe(1);
    expect(w.model.requests[1]?.modelId).toBe('cheap');

    const parentTurn2 = w.model.requests[2]!;
    const part = parentTurn2.messages.find((m) => m.role === 'assistant')!.parts.find(isToolUIPart) as { output: unknown };
    expect(part.output).toBe('x is 42 ');
  });

  test('a sub-agent waiting on an approval surfaces on the root run', async () => {
    const w = world([
      { toolCalls: [{ toolCallId: 'c1', toolName: 'worker', input: { prompt: 'do it' } }] },
      { toolCalls: [{ toolCallId: 'k1', toolName: 'read_file', input: { path: 'secret' } }] },
      { text: 'child done' },
      { text: 'parent done' },
    ]);
    const { run } = await w.runs.start({
      tenantId: TENANT,
      definition: {
        kind: 'agent',
        name: 'agent',
        model: 'primary',
        tools: [
          { type: 'agent', name: 'worker', agent: { name: 'worker', model: 'cheap', tools: [readFileTool()], approval: { mode: 'manual' } } },
        ],
      },
      input: { prompt: 'go' },
    });

    await settled(w, run.id);
    const open = await w.interrupts.openUnderRoot(TENANT, run.id);
    const kinds = open.map((i) => i.kind).sort();
    // The parent waits on its child, and the child's approval is visible here too.
    expect(kinds).toEqual(['approval', 'sub_run', 'tool_call']);
    const [child] = await w.store.listChildRuns(run.id);
    expect(open.find((i) => i.kind === 'approval')?.runId).toBe(child!.id);

    const approval = open.find((i) => i.kind === 'approval')!;
    await w.interrupts.resolve(TENANT, approval.id, { approved: true }, 'reviewer');
    await settled(w, run.id);
    const toolCall = (await w.interrupts.openUnderRoot(TENANT, run.id)).find((i) => i.kind === 'tool_call')!;
    await w.interrupts.resolve(TENANT, toolCall.id, { outcome: 'success', output: 'shh' }, 'caller');

    const done = await settled(w, run.id);
    expect(done.status).toBe('completed');
    expect((await w.store.getRun(child!.id))?.status).toBe('completed');
  });

  test('two sub-agents fan out and the parent resumes exactly once', async () => {
    const w = world([
      {
        toolCalls: [
          { toolCallId: 'a', toolName: 'left', input: { prompt: 'l' } },
          { toolCallId: 'b', toolName: 'right', input: { prompt: 'r' } },
        ],
      },
      { text: 'L' },
      { text: 'R' },
      { text: 'L and R' },
    ]);
    const { run } = await w.runs.start({
      tenantId: TENANT,
      definition: {
        kind: 'agent',
        name: 'agent',
        model: 'primary',
        tools: [
          { type: 'agent', name: 'left', agent: { name: 'left', model: 'cheap' } },
          { type: 'agent', name: 'right', agent: { name: 'right', model: 'cheap' } },
        ],
      },
      input: { prompt: 'both' },
    });

    const done = await settled(w, run.id);
    expect(done.status).toBe('completed');
    expect(done.turnsCompleted).toBe(2);
    expect(w.model.requests.filter((r) => r.modelId === 'primary')).toHaveLength(2);
    expect((await stepFrames(w, run.id)).map((f) => f.key)).toEqual(['turn:1', 'turn:1:dispatch', 'turn:2']);
  });

  test('a retryable provider error backs off and retries; with the fallback plugin, the third attempt falls back', async () => {
    const w = world(
      [{ fail: { status: 503, message: 'overloaded' } }, { fail: { status: 503, message: 'still overloaded' } }, { text: 'from the fallback' }],
      { plugins: { failover: { kind: 'fallback', models: ['fallback'], breaker: false } } },
    );
    const { run } = await w.runs.start({
      tenantId: TENANT,
      definition: { kind: 'agent', name: 'agent', model: 'primary', plugins: ['failover'] },
      input: { prompt: 'go' },
    });

    let state = await settled(w, run.id);
    expect(state.status).toBe('waiting');
    let [frame] = await stepFrames(w, run.id);
    expect(frame?.status).toBe('retry_wait');
    expect(frame?.attempt).toBe(1);
    expect(frame?.nextAttemptAt?.getTime() ?? 0).toBeGreaterThan(w.clock.now().getTime());

    state = await tickTo(w, run.id);
    [frame] = await stepFrames(w, run.id);
    expect(frame?.attempt).toBe(2);
    expect(state.status).toBe('waiting');

    state = await tickTo(w, run.id);
    expect(state.status).toBe('completed');
    expect(w.model.requests.map((r) => r.modelId)).toEqual(['primary', 'primary', 'fallback']);
    [frame] = await stepFrames(w, run.id);
    expect(frame?.attempt).toBe(3);
  });

  test('a terminal provider error fails the run without retrying', async () => {
    const w = world([{ fail: { status: 401, message: 'bad key' } }]);
    const { run } = await w.runs.start({ tenantId: TENANT, definition: { kind: 'agent', name: 'agent', model: 'primary' }, input: 'go' });
    const done = await settled(w, run.id);
    expect(done.status).toBe('failed');
    expect(done.error?.kind).toBe('provider_auth');
    expect(w.model.requests).toHaveLength(1);
  });

  test('a dropped stream abandons the partial message and the retry starts clean', async () => {
    const w = world([
      { text: 'one two three four', abortAfterChunks: 2, fail: { message: 'socket hang up' } },
      { text: 'complete answer' },
    ]);
    const { run } = await w.runs.start({ tenantId: TENANT, definition: { kind: 'agent', name: 'agent', model: 'primary' }, input: 'go' });
    await settled(w, run.id);
    const done = await tickTo(w, run.id);
    expect(done.status).toBe('completed');

    const messages = await w.transcript.messages(done.conversationId as string);
    expect(messages.filter((m) => m.role === 'assistant')).toHaveLength(1);
    const text = messages[1]!.parts.find((p) => p.type === 'text') as { text: string };
    expect(text.text).toBe('complete answer ');
    // The second attempt was not shown the debris of the first.
    expect(w.model.requests[1]!.messages.filter((m) => m.role === 'assistant')).toHaveLength(0);
  });

  test('a crash after the provider finished does not call the model twice', async () => {
    const w = world([{ text: 'answer' }]);
    const { run } = await w.runs.start({ tenantId: TENANT, definition: { kind: 'agent', name: 'agent', model: 'primary' }, input: 'go' });
    await settled(w, run.id);
    const [frame] = await stepFrames(w, run.id);

    // Rewind the frame to look like a pod that died after checkpointing
    // the finished result but before marking the frame completed.
    const raw = w.store.frames.get(frame!.id)!;
    raw.status = 'running';
    raw.leaseUntil = new Date(w.clock.now().getTime() - 1);
    raw.endedAt = null;
    w.store.runs.get(run.id)!.status = 'running';
    w.store.runs.get(run.id)!.leaseUntil = null;

    await w.sweeper.sweep();
    const done = await settled(w, run.id);
    expect(done.status).toBe('completed');
    expect(w.model.requests).toHaveLength(1);
    expect((await stepFrames(w, run.id))[0]?.attempt).toBe(2);
  });

  test('maxTurns is a terminal failure', async () => {
    const w = world([
      { toolCalls: [{ toolCallId: 'c1', toolName: 'read_file', input: { path: 'a' } }] },
      { toolCalls: [{ toolCallId: 'c2', toolName: 'read_file', input: { path: 'b' } }] },
    ]);
    const { run } = await w.runs.start({
      tenantId: TENANT,
      definition: { kind: 'agent', name: 'agent', model: 'primary', tools: [readFileTool()], maxTurns: 2 },
      input: 'go',
    });
    for (let i = 0; i < 2; i += 1) {
      await settled(w, run.id);
      const [open] = await w.interrupts.openUnderRoot(TENANT, run.id);
      await w.interrupts.resolve(TENANT, open!.id, { outcome: 'success', output: 'x' }, 't');
    }
    const done = await settled(w, run.id);
    expect(done.status).toBe('failed');
    expect(done.error?.kind).toBe('max_turns');
  });

  test('structured output reuses the final answer when it already validates', async () => {
    const w = world([{ text: '{"score": 4, "reason": "fine"}' }]);
    const { run } = await w.runs.start({
      tenantId: TENANT,
      definition: {
        kind: 'agent',
        name: 'agent',
        model: 'primary',
        tools: [readFileTool()],
        outputSchema: { type: 'object', properties: { score: { type: 'number' }, reason: { type: 'string' } }, required: ['score'] },
      },
      input: 'rate it',
    });
    const done = await settled(w, run.id);
    expect(done.status).toBe('completed');
    expect((done.output as { structured: unknown }).structured).toEqual({ score: 4, reason: 'fine' });
    expect(w.model.requests).toHaveLength(1);
  });

  test('structured output runs an extract pass when the answer is prose', async () => {
    const w = world([{ text: 'I would give it a four.' }, { text: '{"score": 4}' }]);
    const { run } = await w.runs.start({
      tenantId: TENANT,
      definition: {
        kind: 'agent',
        name: 'agent',
        model: 'primary',
        tools: [readFileTool()],
        outputSchema: { type: 'object', properties: { score: { type: 'number' } }, required: ['score'] },
      },
      input: 'rate it',
    });
    const done = await settled(w, run.id);
    expect(done.status).toBe('completed');
    expect((done.output as { structured: unknown }).structured).toEqual({ score: 4 });
    expect(w.model.requests[1]?.outputSchema).toBeDefined();
    expect((await stepFrames(w, run.id)).map((f) => f.key)).toEqual(['turn:1', 'turn:1:extract']);
  });

  test('cancelling a waiting run closes its interrupts and cascades to children', async () => {
    const w = world([
      { toolCalls: [{ toolCallId: 'c1', toolName: 'worker', input: { prompt: 'x' } }] },
      { toolCalls: [{ toolCallId: 'k1', toolName: 'read_file', input: { path: 'p' } }] },
    ]);
    const { run } = await w.runs.start({
      tenantId: TENANT,
      definition: { kind: 'agent', name: 'agent', model: 'primary', tools: [{ type: 'agent', name: 'worker', agent: { name: 'worker', model: 'cheap', tools: [readFileTool()] } }] },
      input: 'go',
    });
    await settled(w, run.id);
    expect((await w.interrupts.openUnderRoot(TENANT, run.id)).length).toBe(2);

    await w.runs.cancel(TENANT, run.id, 'changed my mind');
    const done = await settled(w, run.id);
    expect(done.status).toBe('cancelled');
    expect(await w.interrupts.openUnderRoot(TENANT, run.id)).toHaveLength(0);
    const [child] = await w.store.listChildRuns(run.id);
    expect(child?.status).toBe('cancelled');
  });

  test('cancelling a run aborts its model call mid-stream', async () => {
    const w = world([{ text: 'a long answer', holdUntilAborted: true }]);
    const { run } = await w.runs.start({ tenantId: TENANT, definition: { kind: 'agent', name: 'agent', model: 'primary' }, input: 'go' });
    while (w.model.requests.length === 0) await Bun.sleep(1);

    // Without the broadcast, the step only notices on its 30s heartbeat and
    // this test times out.
    await w.runs.cancel(TENANT, run.id, 'stop');
    const done = await settled(w, run.id);
    expect(done.status).toBe('cancelled');
    expect(w.model.requests[0]?.signal.aborted).toBe(true);
    const [frame] = await stepFrames(w, run.id);
    expect(frame?.status).toBe('cancelled');
    expect(w.bus.published.map((event) => event.type)).toContain('run.cancel_requested');
  });

  test('starting twice with one idempotency key is one run', async () => {
    const w = world([{ text: 'a' }]);
    const first = await w.runs.start({ tenantId: TENANT, definition: { kind: 'agent', name: 'agent', model: 'primary' }, input: 'go', idempotencyKey: 'k' });
    const second = await w.runs.start({ tenantId: TENANT, definition: { kind: 'agent', name: 'agent', model: 'primary' }, input: 'go', idempotencyKey: 'k' });
    expect(second.created).toBe(false);
    expect(second.run.id).toBe(first.run.id);
    await settled(w, first.run.id);
    expect(w.model.requests).toHaveLength(1);
  });

  test('a replay from a frame re-runs what came after it on a forked transcript', async () => {
    const w = world([
      { toolCalls: [{ toolCallId: 'c1', toolName: 'read_file', input: { path: 'a' } }] },
      { text: 'first ending' },
    ]);
    const { run } = await w.runs.start({
      tenantId: TENANT,
      definition: { kind: 'agent', name: 'agent', model: 'primary', tools: [readFileTool()] },
      input: 'go',
    });
    await settled(w, run.id);
    const [open] = await w.interrupts.openUnderRoot(TENANT, run.id);
    await w.interrupts.resolve(TENANT, open!.id, { outcome: 'success', output: 'x' }, 't');
    const done = await settled(w, run.id);
    expect(done.status).toBe('completed');

    // Keep turn 1, ask again from there. The dispatch is not carried over, so
    // the replay re-asks for turn 1's tool call and then takes a fresh turn 2.
    w.model.push({ text: 'second ending' });
    const turn1 = (await w.store.listFrames(run.id)).find((frame) => frame.key === 'turn:1');
    const replay = await w.runs.replayFrom(TENANT, run.id, turn1!.seq);
    await settled(w, replay.id);
    const reopened = await w.interrupts.openUnderRoot(TENANT, replay.id);
    expect(reopened).toHaveLength(1);
    expect(replay.conversationId).not.toBe(run.conversationId);
    expect(replay.metadata.replayOf).toBe(run.id);
    await w.interrupts.resolve(TENANT, reopened[0]!.id, { outcome: 'success', output: 'y' }, 't');
    const replayed = await settled(w, replay.id);
    expect(replayed.status).toBe('completed');
    expect((replayed.output as { text: string }).text).toBe('second ending ');
  });
});

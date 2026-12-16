import { describe, expect, test } from 'bun:test';
import type { InvokeCommand } from '@aws-sdk/client-lambda';
import type { HandedOut } from '../../src/harness/application/tool-hand-outs.js';
import { LambdaToolSender } from '../../src/harness/infrastructure/push/lambda-tool-sender.js';
import type { ToolWorkBatch } from '@junction/shared/v1';

function handed(id: string, input: unknown = {}): HandedOut {
  const now = new Date();
  return {
    interrupt: {
      id,
      runId: 'run_a',
      rootRunId: 'run_a',
      tenantId: 'ten_a',
      frameId: 'frm_a',
      kind: 'tool_call',
      status: 'open',
      key: `tool_call:${id}`,
      payload: { toolName: 'read_file', input },
      reservationId: null,
      heldClaims: [],
      soleHolder: false,
      settledHolds: [],
      resolution: null,
      resolvedBy: null,
      resolvedHandout: null,
      dueAt: null,
      createdAt: now,
      resolvedAt: null,
    },
    queue: 'files',
    handout: 1,
    leaseUntil: new Date(now.getTime() + 60_000),
  };
}

function lambda() {
  const invokes: { functionName: string; type: string; batch: ToolWorkBatch }[] = [];
  const client = {
    send: async (command: InvokeCommand) => {
      const input = command.input;
      invokes.push({ functionName: String(input.FunctionName), type: String(input.InvocationType), batch: JSON.parse(Buffer.from(input.Payload as Uint8Array).toString()) });
      return {};
    },
  };
  return { client: client as never, invokes };
}

describe('the Lambda tool sender', () => {
  test("invokes the queue's function asynchronously with the calls", async () => {
    const { client, invokes } = lambda();
    const sender = new LambdaToolSender(client, { functionName: 'tools-{queue}:live' });
    await sender.send('ten_a', 'files', [handed('int_1'), handed('int_2')]);

    expect(invokes).toHaveLength(1);
    expect(invokes[0]).toMatchObject({ functionName: 'tools-files:live', type: 'Event' });
    expect(invokes[0]?.batch).toMatchObject({ kind: 'junction.tool_calls', tenantId: 'ten_a', queue: 'files' });
    expect(invokes[0]?.batch.calls.map((call) => call.interrupt.id)).toEqual(['int_1', 'int_2']);
  });

  test('splits calls across invokes so each fits the payload limit', async () => {
    const { client, invokes } = lambda();
    const sender = new LambdaToolSender(client, { functionName: 'tools' });
    const big = 'x'.repeat(100_000);
    await sender.send('ten_a', 'files', [handed('int_1', big), handed('int_2', big), handed('int_3', big)]);

    expect(invokes.map((invoke) => invoke.batch.calls.length)).toEqual([2, 1]);
    expect(invokes.every((invoke) => invoke.functionName === 'tools')).toBe(true);
  });
});

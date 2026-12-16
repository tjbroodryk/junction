import { InvokeCommand, type LambdaClient } from '@aws-sdk/client-lambda';
import type { HandedOut, ToolSender } from '../../application/tool-hand-outs.js';
import type { ToolWorkBatch } from '@junction/shared/v1';
import { toolWorkToWire } from '../../interface/wire.js';

export interface LambdaToolSenderOptions {
  /**
   * The function a queue's calls go to. `{queue}` is replaced with the queue
   * name (`tools-{queue}`, `tool-worker:{queue}` for an alias); without it,
   * every queue goes to the one function.
   */
  functionName: string;
}

/** Under Lambda's limit for an asynchronous invoke's payload, with room for the envelope. */
const MAX_PAYLOAD_BYTES = 240_000;

/**
 * The `lambda` transport: a queue's calls as asynchronous invokes of its
 * function, as many to an invoke as fit. The function resolves each call
 * through the API, as the SDK's `workers.lambdaHandler` does. Lambda retries
 * a failed invoke itself; one that never got there, or a function that died
 * without resolving, is requeued when the lease runs out.
 */
export class LambdaToolSender implements Extract<ToolSender, { kind: 'push' }> {
  readonly kind = 'push' as const;
  readonly name = 'lambda';

  constructor(
    private readonly lambda: Pick<LambdaClient, 'send'>,
    private readonly options: LambdaToolSenderOptions,
  ) {}

  functionFor(queue: string): string {
    return this.options.functionName.replaceAll('{queue}', queue);
  }

  async send(tenantId: string, queue: string, calls: readonly HandedOut[]): Promise<void> {
    const functionName = this.functionFor(queue);
    for (const batch of batches(tenantId, queue, calls)) {
      await this.lambda.send(new InvokeCommand({ FunctionName: functionName, InvocationType: 'Event', Payload: Buffer.from(JSON.stringify(batch)) }));
    }
  }
}

/** The calls in invokes that each fit. A single call bigger than the limit goes alone, and Lambda refuses it; its lease brings it back. */
function batches(tenantId: string, queue: string, calls: readonly HandedOut[]): ToolWorkBatch[] {
  const out: ToolWorkBatch[] = [];
  let current: ToolWorkBatch = { kind: 'junction.tool_calls', tenantId, queue, calls: [] };
  let size = 0;
  for (const call of calls) {
    const work = toolWorkToWire(call);
    const bytes = Buffer.byteLength(JSON.stringify(work));
    if (current.calls.length > 0 && size + bytes > MAX_PAYLOAD_BYTES) {
      out.push(current);
      current = { kind: 'junction.tool_calls', tenantId, queue, calls: [] };
      size = 0;
    }
    current.calls.push(work);
    size += bytes;
  }
  if (current.calls.length > 0) out.push(current);
  return out;
}

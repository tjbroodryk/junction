import { createHash } from 'node:crypto';
import { InvokeCommand, type LambdaClient } from '@aws-sdk/client-lambda';
import type { ScheduledWake, WakeSender } from '../../application/wake-dispatcher.js';
import type { WakeMessage } from '../../domain/wake.js';

export interface LambdaWakeSenderOptions {
  /** The advance function, qualified (`junction-advance:live`). */
  advanceFunction: string;
  /**
   * A durable function that waits and then invokes the advance function
   * (`deploy/lambda/timer`). With it, a delayed wake is handed over at once
   * and held by Lambda; without it, delayed wakes wait in the outbox.
   */
  timerFunction: string | null;
  token: string | null;
}

/**
 * Wakes as asynchronous Lambda invocations. The function runs the API image
 * behind the Lambda Web Adapter, which hands a non-HTTP payload to
 * `AWS_LWA_PASS_THROUGH_PATH`, set to `/v1/internal/wake`, as a POST
 * with the payload as its body.
 */
export class LambdaWakeSender implements WakeSender {
  readonly name: string;
  readonly queues = true;
  readonly holdsDelays: boolean;

  constructor(
    private readonly lambda: Pick<LambdaClient, 'send'>,
    private readonly options: LambdaWakeSenderOptions,
  ) {
    this.holdsDelays = options.timerFunction !== null;
    this.name = `lambda ${options.advanceFunction}${options.timerFunction ? ` (timers: ${options.timerFunction})` : ''}`;
  }

  async send(wake: ScheduledWake): Promise<void> {
    const message: WakeMessage = {
      ...(wake.target.kind === 'advance' ? { kind: 'advance' as const, runId: wake.target.runId } : { kind: 'drain' as const, resourceKey: wake.target.resourceKey }),
      wakeId: wake.id,
      ...(this.options.token ? { token: this.options.token } : {}),
    };
    const delayMs = wake.dueAt.getTime() - Date.now();
    if (delayMs <= 0 || !this.options.timerFunction) {
      await this.lambda.send(new InvokeCommand({ FunctionName: this.options.advanceFunction, InvocationType: 'Event', Payload: Buffer.from(JSON.stringify(message)) }));
      return;
    }
    try {
      await this.lambda.send(
        new InvokeCommand({
          FunctionName: this.options.timerFunction,
          InvocationType: 'Event',
          // Lambda refuses a second execution of one name, so a wake scheduled
          // twice under one dedupe key starts one timer.
          DurableExecutionName: executionName(wake),
          Payload: Buffer.from(JSON.stringify({ delaySeconds: Math.ceil(delayMs / 1_000), wake: message })),
        }),
      );
    } catch (error) {
      if ((error as { name?: string }).name === 'DurableExecutionAlreadyStartedException') return;
      throw error;
    }
  }
}

/** At most 64 of `[A-Za-z0-9_-]`: the dedupe key hashed, or the wake's own id. */
export function executionName(wake: Pick<ScheduledWake, 'id' | 'dedupeKey'>): string {
  return wake.dedupeKey ? createHash('sha256').update(wake.dedupeKey).digest('hex') : `wake-${wake.id}`;
}

import type { RunApprovals } from '@junction/shared/v1';
import type { NewBusEvent } from '../../event-bus/domain/bus-event.js';
import type { Interrupt } from '../domain/interrupt.js';
import type { Run } from '../domain/run.js';

/**
 * What the harness tells the bus. Every event is keyed by the run it is
 * about, so a listener following one run filters on `key` alone.
 *
 * Payloads are a summary, not the row: a run's definition and input, an
 * interrupt's tool input, can be large, and a subscriber that needs them
 * reads the store by id. The exception is `interrupt.opened`, whose payload
 * is what a webhook acts on.
 */
export const HarnessEvents = {
  RunCreated: 'run.created',
  RunWaiting: 'run.waiting',
  RunCancelRequested: 'run.cancel_requested',
  RunCompleted: 'run.completed',
  RunFailed: 'run.failed',
  RunCancelled: 'run.cancelled',
  /** A root's approval overrides were set or cleared, for its tree or its conversation. */
  RunApprovalsChanged: 'run.approvals_changed',
  /** A message was sent to the conversation: keyed by the run that will read it, the one going or the one started for it. */
  RunMessageReceived: 'run.message_received',
  /** A turn's `deliver` step put sent messages into the conversation. */
  RunMessagesDelivered: 'run.messages_delivered',
  InterruptOpened: 'interrupt.opened',
  InterruptResolved: 'interrupt.resolved',
  InterruptExpired: 'interrupt.expired',
  InterruptCancelled: 'interrupt.cancelled',
  /**
   * A tool call the caller marked retryable is waiting out its backoff. When
   * it is handed out again it is announced as `interrupt.opened` once more,
   * with the next `attempt`, since that is the event a webhook runs a tool on.
   */
  InterruptRetrying: 'interrupt.retrying',
  /** A signal, not an event: chunks reached the stream log. */
  StreamAppended: 'stream.appended',
  /** Signals, not events: a step's attempt started, or ended however it ended. What a reader shows of steps moves on these. */
  StepStarted: 'step.started',
  StepEnded: 'step.ended',
} as const;

export type RunEventKind = 'created' | 'waiting' | 'cancel_requested' | 'completed' | 'failed' | 'cancelled';

export function runEvent(run: Run, kind: RunEventKind): NewBusEvent {
  return {
    type: `run.${kind}`,
    tenantId: run.tenantId,
    key: run.id,
    payload: {
      runId: run.id,
      rootRunId: run.rootRunId,
      parentRunId: run.parentRunId,
      processKind: run.processKind,
      processName: run.processName,
      status: run.status,
      depth: run.depth,
      conversationId: run.conversationId,
      turnsCompleted: run.turnsCompleted,
      error: run.error,
    },
  };
}

/**
 * Every pod aborts its in-flight steps for the run on hearing this. The step
 * heartbeat re-reads `cancel_requested_at` too, so a lost one costs latency.
 */
export function cancelRequestedEvent(run: Run): NewBusEvent {
  const event = runEvent(run, 'cancel_requested');
  return { ...event, payload: { ...event.payload, reason: run.cancelReason } };
}

/** Messages sent to `run`'s conversation for `run` to read (`run.message_received`), or, with `delivered`, the ones a turn took. */
export function inboxEvent(
  run: Pick<Run, 'id' | 'tenantId' | 'rootRunId' | 'conversationId'>,
  messages: readonly { id: string; seq: number; mode: string; message: { id: string } }[],
  delivered = false,
): NewBusEvent {
  return {
    type: delivered ? HarnessEvents.RunMessagesDelivered : HarnessEvents.RunMessageReceived,
    tenantId: run.tenantId,
    key: run.id,
    payload: {
      runId: run.id,
      rootRunId: run.rootRunId,
      conversationId: run.conversationId,
      messages: messages.map((message) => ({ id: message.id, seq: message.seq, mode: message.mode, messageId: message.message.id })),
    },
  };
}

export function approvalsChangedEvent(root: Pick<Run, 'id' | 'tenantId'>, scope: 'run' | 'conversation', approvals: RunApprovals | null): NewBusEvent {
  return {
    type: HarnessEvents.RunApprovalsChanged,
    tenantId: root.tenantId,
    key: root.id,
    payload: { runId: root.id, rootRunId: root.id, scope, approvals },
  };
}

export function interruptEvent(interrupt: Interrupt): NewBusEvent {
  return {
    type: interrupt.status === 'open' ? HarnessEvents.InterruptOpened : `interrupt.${interrupt.status}`,
    tenantId: interrupt.tenantId,
    key: interrupt.runId,
    payload: {
      interruptId: interrupt.id,
      runId: interrupt.runId,
      rootRunId: interrupt.rootRunId,
      kind: interrupt.kind,
      key: interrupt.key,
      status: interrupt.status,
      dueAt: interrupt.dueAt?.toISOString() ?? null,
      ...(interrupt.status === 'open' ? { payload: interrupt.payload } : { resolvedBy: interrupt.resolvedBy }),
    },
  };
}

export function interruptRetryingEvent(interrupt: Interrupt): NewBusEvent {
  return {
    type: HarnessEvents.InterruptRetrying,
    tenantId: interrupt.tenantId,
    key: interrupt.runId,
    payload: {
      interruptId: interrupt.id,
      runId: interrupt.runId,
      rootRunId: interrupt.rootRunId,
      kind: interrupt.kind,
      key: interrupt.key,
      attempt: interrupt.payload.attempt,
      retryAt: interrupt.payload.retryAt,
      lastError: interrupt.payload.lastError,
    },
  };
}

export function streamAppended(run: Run, attemptId: string, seq: number): NewBusEvent {
  return { type: HarnessEvents.StreamAppended, tenantId: run.tenantId, key: run.id, payload: { attemptId, seq, rootRunId: run.rootRunId } };
}

export function stepEvent(run: Pick<Run, 'id' | 'tenantId' | 'rootRunId'>, frameId: string, phase: 'started' | 'ended'): NewBusEvent {
  return {
    type: phase === 'started' ? HarnessEvents.StepStarted : HarnessEvents.StepEnded,
    tenantId: run.tenantId,
    key: run.id,
    payload: { frameId, rootRunId: run.rootRunId },
  };
}

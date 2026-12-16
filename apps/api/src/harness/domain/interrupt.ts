import type { InterruptKind, InterruptStatus } from '@junction/shared/v1';
import type { ResourceClaim, Usage } from './resources.js';

export type { InterruptKind, InterruptStatus };

/**
 * A step's reservation, held past the step by an interrupt: a `tool_call`
 * the caller is running, a `sub_run` whose child is, or the approval in front
 * of a child. `heldClaims` are this call's share. Kept in columns of its own,
 * not the payload, which is what a worker is handed.
 */
export interface InterruptHold {
  reservationId: string;
  heldClaims: ResourceClaim[];
  /**
   * Set by the step that opened the call when nothing else will ever hold
   * this reservation: a workflow's tool node, or a model turn with one call.
   * A `tool_call` so marked settles the moment it closes, without looking for
   * other holders.
   */
  soleHolder?: true;
}

/**
 * An attempt of a call that has finished while the call goes on: a tool
 * call the caller marked retryable. Kept with what that attempt reported
 * until its reservation settles.
 */
export interface SettledHold extends InterruptHold {
  usage: Usage | null;
}

export interface Interrupt {
  id: string;
  runId: string;
  rootRunId: string;
  tenantId: string;
  frameId: string | null;
  kind: InterruptKind;
  status: InterruptStatus;
  key: string;
  payload: Record<string, unknown>;
  /** The reservation it holds now, if any: null between a retried call's attempts. `heldBy` reads the three as one. */
  reservationId: string | null;
  /** Its share of the step's claims, kept across attempts: a retry books again from them. */
  heldClaims: ResourceClaim[];
  soleHolder: boolean;
  /** Earlier attempts' holds, not yet settled. */
  settledHolds: SettledHold[];
  resolution: Record<string, unknown> | null;
  resolvedBy: string | null;
  /** The hand-out of a tool call whose result closed it, when the worker said: how a resent result knows it stood. */
  resolvedHandout: number | null;
  dueAt: Date | null;
  createdAt: Date;
  resolvedAt: Date | null;
}

export interface NewInterrupt {
  id: string;
  runId: string;
  rootRunId: string;
  tenantId: string;
  frameId: string | null;
  kind: InterruptKind;
  key: string;
  payload: Record<string, unknown>;
  hold?: InterruptHold;
  /**
   * A call's claims with no reservation yet: it waits on an approval, and
   * claims them once approved. Ignored when `hold` is given.
   */
  claims?: ResourceClaim[];
  dueAt?: Date | null;
  /** The run's, for a tool call offered as it opens, so the write need not read the run. Not stored on the interrupt. */
  priority?: number;
  /**
   * For a tool call offered as it opens to a push sender: written
   * already handed out, on a lease this long, to be sent once it commits.
   * One write, not an offer and then a hand-out. Not stored on the interrupt.
   */
  leaseMs?: number;
}

/** A tool call offered to its queue as it opened: `leaseUntil` when already handed out, on that lease. */
export interface OfferedCall {
  id: string;
  leaseUntil: Date | null;
}

/**
 * Interrupt keys, like frame keys: the identity that makes creating one twice
 * a no-op rather than a second thing to wait on.
 */
export const InterruptKeys = {
  toolCall: (toolCallId: string) => `tool_call:${toolCallId}`,
  approval: (toolCallId: string) => `approval:${toolCallId}`,
  subRun: (ref: string) => `sub_run:${ref}`,
  humanInput: (ref: string) => `human_input:${ref}`,
  timer: (ref: string) => `timer:${ref}`,
  event: (ref: string) => `event:${ref}`,
  runGroup: (ref: string) => `run_group:${ref}`,
  resource: (ref: string) => `resource:${ref}`,
  /** `ask` counts a frame's calls from 1: a failed call is followed by another, not reopened. */
  modelCall: (frameKey: string, ask: number) => `model_call:${frameKey}:${ask}`,
};

/** The shapes `payload` takes, per kind. Read by the orchestrators and the resolvers. */
export interface ToolCallPayload extends Record<string, unknown> {
  toolCallId: string;
  toolName: string;
  input: unknown;
  /**
   * Not yet cleared to run: an approval is open for it, or it was approved
   * and its `tool.approved` step has not claimed its resources yet.
   */
  awaitingApproval?: boolean;
  turn?: number;
  /** The run's, so resolving it needs no read of the run. Null for a workflow. */
  conversationId?: string | null;
  /** The tool queue its workers take it from. Absent when the caller resolves it. */
  queue?: string;
  /** The caller marked a failure retryable: the call waits until `retryAt`, then goes out again. */
  awaitingRetry?: boolean;
  /** ISO time; null once the retry has gone out. */
  retryAt?: string | null;
  /** Which attempt this is, from 1. Absent until a retry. */
  attempt?: number;
  /** The failed attempt's error text, for the `interrupt.retrying` event. */
  lastError?: string;
}

export interface ApprovalPayload extends Record<string, unknown> {
  subject: 'tool_call' | 'sub_run';
  toolCallId: string;
  toolName: string;
  input: unknown;
}

export interface SubRunPayload extends Record<string, unknown> {
  childRunId: string;
  /** When the child resolves a tool call in an agent parent. */
  toolCallId?: string;
  toolName?: string;
  /** Approved, its child not started: the `tool.approved` step claims its resources, then starts it. */
  awaitingAdmission?: boolean;
}

export interface TimerPayload extends Record<string, unknown> {
  reason: string;
}

export interface ExternalEventPayload extends Record<string, unknown> {
  event: string;
}

export interface RunGroupPayload extends Record<string, unknown> {
  groupKey: string;
}

/** What resolving a `sub_run` records: the child's terminal state. */
export interface SubRunResolution extends Record<string, unknown> {
  status: 'completed' | 'failed' | 'cancelled';
  output?: unknown;
  error?: { kind: string; message: string } | null;
}

/** How a caller reports a tool call. Mirrors `ToolResultInput` on the wire. */
export interface ToolCallResolution extends Record<string, unknown> {
  outcome: 'success' | 'error' | 'denied';
  output?: unknown;
  errorText?: string;
  reason?: string;
}

export interface ApprovalResolution extends Record<string, unknown> {
  approved: boolean;
  reason?: string;
}

export function isOpen(interrupt: Interrupt): boolean {
  return interrupt.status === 'open';
}

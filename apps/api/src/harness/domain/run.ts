import { BUILTIN_PROCESS_PREFIX, type ProcessDefinition, type ProcessKind, type RunApprovals, type RunStatus, type RunTrigger } from '@junction/shared/v1';
import type { RunError } from './frame.js';

export type { ProcessKind, RunStatus, RunTrigger };

/**
 * A run as the harness holds it. Dates are `Date`s here and strings on the
 * wire; the interface layer converts.
 */
export interface Run {
  id: string;
  tenantId: string;
  processKind: ProcessKind;
  processName: string;
  status: RunStatus;
  groupKey: string | null;
  idempotencyKey: string | null;
  /** What was asked for under `idempotencyKey`, hashed: a second ask with the key must match it. */
  idempotencyHash: string | null;
  parentRunId: string | null;
  parentInterruptId: string | null;
  rootRunId: string;
  depth: number;
  trigger: RunTrigger;
  /** `RUN_PRIORITY`. */
  priority: number;
  definition: ProcessDefinition;
  input: unknown;
  output: unknown;
  error: RunError | null;
  conversationId: string | null;
  turnsCompleted: number;
  cancelRequestedAt: Date | null;
  cancelReason: string | null;
  leasedBy: string | null;
  leaseUntil: Date | null;
  wakeRequested: boolean;
  nextWakeAt: Date | null;
  metadata: Record<string, unknown>;
  /** Where its direct tool calls go when the tool names no queue; null, the caller resolves them. */
  toolQueue: string | null;
  /** On a root: its first grant on any key, stamped once. */
  firstGrantedAt: Date | null;
  /**
   * The approval overrides it is under: its tree's and its conversation's,
   * written to every live run of the tree when either is set, and copied
   * from the root when a child starts. Read with the run, so deciding a
   * call costs nothing more.
   */
  approvals: RunApprovals | null;
  /** Messages sent to its conversation, by seq, that its turns take. Its `deliver` frames say how far they got. */
  inboxSeq: number;
  /** The last message queued behind it; above 0, its end starts the next run. */
  queuedSeq: number;
  /** The run a `now` message asked for, started under this id once this one ends. */
  followUpRunId: string | null;
  createdAt: Date;
  updatedAt: Date;
  startedAt: Date | null;
  endedAt: Date | null;
}

export const TERMINAL_RUN_STATUSES: readonly RunStatus[] = ['completed', 'failed', 'cancelled'];

export function isTerminalRun(status: RunStatus): boolean {
  return TERMINAL_RUN_STATUSES.includes(status);
}

/** What `start` needs. Everything else has a default or is derived. */
export interface NewRun {
  id: string;
  tenantId: string;
  processKind: ProcessKind;
  processName: string;
  definition: ProcessDefinition;
  input: unknown;
  groupKey?: string | null;
  idempotencyKey?: string | null;
  idempotencyHash?: string | null;
  parentRunId?: string | null;
  parentInterruptId?: string | null;
  rootRunId?: string;
  depth?: number;
  trigger?: RunTrigger;
  priority?: number;
  conversationId?: string | null;
  metadata?: Record<string, unknown>;
  toolQueue?: string | null;
  /** A root's: its conversation's override, as the run starts. A child's are copied from its root as it is written. */
  approvals?: RunApprovals | null;
  /** A run started from its conversation's inbox: the highest seq waiting, all taken by its first turn. */
  inboxSeq?: number;
}

/** On a run's metadata: its first turn takes everything its conversation's inbox holds up to its `inboxSeq`, queued messages too. */
export const FROM_INBOX = 'fromInbox';
/** On an inbox run's metadata: the run on the conversation before it. */
export const INBOX_AFTER = 'after';

/** A run's metadata without what junction adds to an inbox run: what the caller set, to carry to the next run on its conversation. */
export function callerMetadata(metadata: Record<string, unknown> | undefined): Record<string, unknown> {
  const { [FROM_INBOX]: _from, [INBOX_AFTER]: _after, ...rest } = metadata ?? {};
  return rest;
}

/** The process a definition describes, as its runs carry it. */
export function processOf(definition: ProcessDefinition): { processKind: ProcessKind; processName: string } {
  switch (definition.kind) {
    case 'agent':
      return { processKind: 'agent', processName: definition.name };
    case 'workflow':
      return { processKind: 'workflow', processName: definition.name };
    case 'tool':
      return { processKind: 'tool', processName: definition.tool.name };
  }
}

/** One of junction's own, such as `junction.compact`. */
export function isBuiltinProcess(name: string): boolean {
  return name.startsWith(BUILTIN_PROCESS_PREFIX);
}

/** What `GET /v1/runs` narrows by. */
export interface RunFilter {
  status?: RunStatus[];
  processName?: string;
  processKind?: ProcessKind;
  limit?: number;
}

/** A tenant paused (`groupKey` null), or one run group. */
export interface RunPause {
  tenantId: string;
  groupKey: string | null;
  reason: string | null;
  pausedAt: Date;
}

/**
 * The pause that pauses a run under `groupKey`, of its tenant's pauses: the
 * tenant's own before the group's. A child run carries its root's key, so a
 * paused group pauses the whole tree.
 */
export function pausedBy(pauses: readonly RunPause[], groupKey: string | null): RunPause | null {
  return pauses.find((pause) => pause.groupKey === null) ?? pauses.find((pause) => groupKey !== null && pause.groupKey === groupKey) ?? null;
}

/**
 * Deepest-first, most-progressed-first, then oldest.
 *
 * The ordering the resource gate and the sweeper both use when there is more
 * to do than capacity: a run three turns in beats a run that has not started,
 * so under contention things finish rather than everything starting and
 * nothing completing. `priority` sits above all of it: the caller said so.
 */
export function comparePriority(a: Run, b: Run): number {
  if (a.priority !== b.priority) return b.priority - a.priority;
  if (a.turnsCompleted !== b.turnsCompleted) return b.turnsCompleted - a.turnsCompleted;
  if (a.depth !== b.depth) return b.depth - a.depth;
  return a.createdAt.getTime() - b.createdAt.getTime();
}

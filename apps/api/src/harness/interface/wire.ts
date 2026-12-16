import type {
  CollectionDefinition,
  ConversationDetail,
  PauseState,
  SentMessage,
  StoredCompactionPolicy,
  ToolWork,
  ToolCallSummary,
  Conversation as WireConversation,
  Frame as WireFrame,
  Interrupt as WireInterrupt,
  Run as WireRun,
  RunDetail as WireRunDetail,
} from '@junction/shared/v1';
import type { CollectionView } from '../application/collections.js';
import type { ConversationDetailView, ConversationView } from '../application/conversations.js';
import type { CompactionPolicyRecord } from '../domain/compaction.js';
import type { InboxMessage } from '../application/ports.js';
import type { HandedOut } from '../application/tool-hand-outs.js';
import type { Frame } from '../domain/frame.js';
import type { Interrupt } from '../domain/interrupt.js';
import type { Run, RunPause } from '../domain/run.js';

/** Dates to ISO strings, lease columns dropped: what a caller sees of a run. */
export function runToWire(run: Run): WireRun {
  return {
    id: run.id,
    processKind: run.processKind,
    processName: run.processName,
    status: run.status,
    groupKey: run.groupKey,
    idempotencyKey: run.idempotencyKey,
    parentRunId: run.parentRunId,
    parentInterruptId: run.parentInterruptId,
    rootRunId: run.rootRunId,
    depth: run.depth,
    trigger: run.trigger,
    priority: run.priority,
    conversationId: run.conversationId,
    output: run.output,
    error: run.error,
    turnsCompleted: run.turnsCompleted,
    cancelRequestedAt: iso(run.cancelRequestedAt),
    metadata: run.metadata,
    toolQueue: run.toolQueue,
    approvals: run.approvals,
    createdAt: run.createdAt.toISOString(),
    startedAt: iso(run.startedAt),
    endedAt: iso(run.endedAt),
  };
}

export function runDetailToWire(run: Run, paused: boolean): WireRunDetail {
  return { ...runToWire(run), definition: run.definition, input: run.input, paused };
}

export function pauseToWire(pause: RunPause | null): PauseState {
  return { paused: pause !== null, pausedAt: iso(pause?.pausedAt ?? null), reason: pause?.reason ?? null };
}

export function frameToWire(frame: Frame): WireFrame {
  return {
    id: frame.id,
    runId: frame.runId,
    seq: frame.seq,
    key: frame.key,
    kind: frame.kind,
    status: frame.status,
    attempt: frame.attempt,
    input: frame.input,
    output: frame.output,
    error: frame.error,
    nextAttemptAt: iso(frame.nextAttemptAt),
    startedAt: frame.startedAt.toISOString(),
    endedAt: iso(frame.endedAt),
  };
}

export function interruptToWire(interrupt: Interrupt): WireInterrupt {
  return {
    id: interrupt.id,
    runId: interrupt.runId,
    rootRunId: interrupt.rootRunId,
    frameId: interrupt.frameId,
    kind: interrupt.kind,
    status: interrupt.status,
    key: interrupt.key,
    payload: interrupt.payload,
    resolution: interrupt.resolution,
    dueAt: iso(interrupt.dueAt),
    createdAt: interrupt.createdAt.toISOString(),
    resolvedAt: iso(interrupt.resolvedAt),
  };
}

export function conversationToWire({ summary, active }: ConversationView): WireConversation {
  return {
    id: summary.id,
    externalId: summary.externalId,
    status: !active ? 'idle' : active.status === 'waiting' ? 'waiting' : 'running',
    activeRunId: active?.id ?? null,
    defaultModelId: summary.defaultModelId,
    system: summary.system,
    metadata: summary.metadata,
    createdAt: summary.createdAt.toISOString(),
    updatedAt: summary.updatedAt.toISOString(),
  };
}

export function conversationDetailToWire(detail: ConversationDetailView): ConversationDetail {
  const { active } = detail;
  return {
    ...conversationToWire(detail),
    outstandingToolCalls: active ? detail.outstanding.map((interrupt) => toolCallSummaryToWire(active, interrupt)) : [],
    pendingMessages: detail.pending.map(sentToWire),
  };
}

export function sentToWire(sent: InboxMessage): SentMessage {
  return {
    id: sent.id,
    conversationId: sent.conversationId,
    seq: sent.seq,
    mode: sent.mode,
    message: sent.message,
    deliveredAt: iso(sent.deliveredAt),
    createdAt: sent.createdAt.toISOString(),
  };
}

function toolCallSummaryToWire(run: Run, interrupt: Interrupt): ToolCallSummary {
  return {
    id: interrupt.id,
    runId: run.id,
    conversationId: run.conversationId ?? '',
    toolCallId: String(interrupt.payload.toolCallId),
    toolName: String(interrupt.payload.toolName),
    ordinal: 0,
    input: interrupt.payload.input,
    status: 'input_available',
    handoutState: interrupt.payload.awaitingApproval === true ? 'waiting' : handedOut(interrupt) ? 'leased' : 'ready',
    // A retry may go again once its backoff is up, and its resources admit it.
    readyAt: interrupt.payload.awaitingRetry === true ? String(interrupt.payload.retryAt) : null,
    leasedAt: handedOut(interrupt) ? interrupt.createdAt.toISOString() : null,
    requestedAt: interrupt.createdAt.toISOString(),
    completedAt: null,
  };
}

/** Out with the caller now: not behind an approval, not waiting out a retry's backoff. */
function handedOut(interrupt: Interrupt): boolean {
  return interrupt.payload.awaitingApproval !== true && interrupt.payload.awaitingRetry !== true;
}

/** A call handed to a worker, as the worker receives it: from a lease, a broker message or an invoke. */
export function toolWorkToWire(handed: HandedOut): ToolWork {
  return {
    interrupt: interruptToWire(handed.interrupt),
    tenantId: handed.interrupt.tenantId,
    queue: handed.queue,
    handout: handed.handout,
    leaseUntil: handed.leaseUntil.toISOString(),
  };
}

export function compactionPolicyToWire(stored: CompactionPolicyRecord): StoredCompactionPolicy {
  return { name: stored.name, policy: stored.policy, updatedAt: stored.updatedAt.toISOString() };
}

/** What `GET /v1/collections/{name}` answers; the shared types have no name for it. */
export interface WireCollection {
  name: string;
  definition: CollectionDefinition;
  pending: number;
  nextFlushAt: string | null;
}

export function collectionToWire(collection: CollectionView): WireCollection {
  return { ...collection, nextFlushAt: iso(collection.nextFlushAt) };
}

function iso(date: Date | null): string | null {
  return date ? date.toISOString() : null;
}

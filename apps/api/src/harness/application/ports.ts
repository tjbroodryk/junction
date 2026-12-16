import type { ApprovalOverride, RunApprovals, SendMode, UIMessage } from '@junction/shared/v1';
import type { FinishFrame, Frame, FrameFence, OpenFrame, PlannedFrame } from '../domain/frame.js';
import type { CatalogModel } from './model-catalog.js';
import type { Interrupt, NewInterrupt, OfferedCall, SettledHold } from '../domain/interrupt.js';
import type { QueueTags, Waiter } from '../domain/fair-queue.js';
import type { CachedTurn } from '../domain/llm-cache.js';
import type { ResourceClaim, Usage } from '../domain/resources.js';
import type { NewRun, Run, RunFilter, RunPause, RunStatus } from '../domain/run.js';

/**
 * The checkpoint store.
 *
 * Every method is one atomic unit against the database. The harness composes
 * them, and the composition is safe because the store's guarantees are the
 * narrow ones listed on each method — a lease is acquired or it is not, a frame
 * key exists once — rather than a transaction held across a model call.
 *
 * Two implementations: Postgres, and an in-memory one that is the test
 * double and the single-pod development mode. The second is why the port
 * is this shape rather than "a drizzle handle": the whole harness has to be
 * provable without Docker.
 */
export interface HarnessStore {
  // ── runs ────────────────────────────────────────────────────────────────
  /** Inserts, or returns the run already holding this tenant's idempotency key. */
  createRun(input: NewRun): Promise<{ run: Run; created: boolean }>;
  /** `createRun` for each, in one statement, in their order. */
  createRuns(inputs: readonly NewRun[]): Promise<{ run: Run; created: boolean }[]>;
  findRunByIdempotencyKey(tenantId: string, key: string): Promise<Run | null>;
  getRun(runId: string): Promise<Run | null>;
  loadRunState(runId: string): Promise<{ run: Run; frames: Frame[]; interrupts: Interrupt[] } | null>;
  /**
   * `loadRunState` for the advance loop, which reloads the whole run on every
   * iteration: frames without their input and checkpoint, the two columns
   * only a step reads (and the largest).
   */
  /** `readPause`: whether its tenant or group is paused, read in the same statement. False when not asked. */
  loadRunForPlanning(runId: string, options?: { readPause?: boolean }): Promise<{ run: Run; frames: PlannedFrame[]; interrupts: Interrupt[]; paused: boolean } | null>;
  /**
   * `resolveInterrupt` for many at once, each with its own resolution: closes
   * the open interrupts `resolutions` names and says which runs this made
   * due. Those, and only those, need a wake. A run it found already due with
   * no advance on it has a wake coming, and the advance that starts sees the
   * resolution. Those already closed are left out of what comes back.
   */
  resolveInterrupts(input: ResolveInput): Promise<{ interrupts: Interrupt[]; wake: string[] }>;
  /** A run's interrupts that hold `reservationId`, or held it on an earlier attempt (`settledHolds`). */
  interruptsHolding(runId: string, reservationId: string): Promise<Interrupt[]>;
  /**
   * Takes the advance lease. Null when another pod holds a live lease or
   * the run is terminal. An expired lease can be acquired: that is how a run on
   * a dead pod is picked up by a live one.
   */
  acquireRunLease(runId: string, podId: string, leaseUntil: Date): Promise<Run | null>;
  renewRunLease(runId: string, podId: string, leaseUntil: Date): Promise<boolean>;
  /** Drops the lease and reports whether a wake arrived while it was held. */
  /**
   * `due`: let go with something owed an advance, the caller to wake it: a
   * resolution that landed meanwhile, or a wake asked for while it was held
   * (`requestWake`), which the release turns into `next_wake_at` now.
   */
  releaseRunLease(runId: string, podId: string, patch: RunPatch): Promise<{ due: boolean }>;
  /** Records that somebody wanted an advance while the lease was held. */
  /**
   * Asks whoever holds the run to advance it once more when they let go.
   * `held` false: nobody held it by the time the note landed, so nobody will
   * read it, and the caller wakes the run itself.
   */
  requestWake(runId: string): Promise<{ held: boolean }>;
  updateRun(runId: string, patch: RunPatch): Promise<Run | null>;
  /**
   * A message sent to the conversation the run is going on: each seq raised
   * to the message's, never lowered, and a `now` message's follow-up id kept
   * when one is set already. Null when the run has ended: the sender starts
   * the next run itself.
   */
  noteSent(runId: string, sent: { inboxSeq?: number; queuedSeq?: number; followUpRunId?: string }): Promise<Run | null>;
  /**
   * Sets one of a tree's approval overrides, `null` clearing it, on the root
   * and every run under it not yet finished: one statement, walked down
   * `parent_run_id`, so a run's own row is all a step reads to decide a call.
   * The root's approvals as they now stand, and the live runs written.
   */
  setTreeApprovals(rootRunId: string, scope: 'run' | 'conversation', override: ApprovalOverride | null): Promise<{ approvals: RunApprovals | null; runIds: string[] }>;
  listChildRuns(runId: string): Promise<Run[]>;
  listRunsByKey(tenantId: string, groupKey: string): Promise<Run[]>;
  listRunsForConversation(conversationId: string): Promise<Run[]>;
  listRuns(tenantId: string, filter: RunFilter & { limit: number }): Promise<Run[]>;

  // ── frames ──────────────────────────────────────────────────────────────
  /**
   * Opens an attempt. On a key already present: a `retry_wait` frame becomes
   * `running` with `attempt + 1`; a terminal frame is returned untouched with
   * `reused: true` so the caller can skip work that is already done.
   */
  openFrame(input: OpenFrame): Promise<{ frame: Frame; reused: boolean }>;
  /**
   * With a fence, lands only on the running attempt it names (see
   * `FrameFence`) and returns null when it no longer is. Without one, it is
   * authoritative: a cancel, or a record nothing is executing.
   */
  finishFrame(frameId: string, patch: FinishFrame, fence?: FrameFence): Promise<Frame | null>;
  /** False when the fence no longer holds. */
  setFrameCheckpoint(frameId: string, checkpoint: Record<string, unknown>, fence?: FrameFence): Promise<boolean>;
  /** False when the frame is no longer running, or no longer the fenced attempt. */
  renewFrameLease(frameId: string, leaseUntil: Date, fence?: FrameFence): Promise<boolean>;
  recordFrameEvent(frameId: string, type: string, payload?: unknown): Promise<void>;
  listFrames(runId: string): Promise<Frame[]>;
  getFrame(frameId: string): Promise<Frame | null>;

  // ── interrupts ──────────────────────────────────────────────────────────
  /** Creates what is new; a key already present is returned as it is. */
  openInterrupts(inputs: NewInterrupt[]): Promise<Interrupt[]>;
  /**
   * `openInterrupts`, with the new tool calls ready for a worker offered on
   * their queue in the same write, where the store can; `offered` names them,
   * and those opened with a `leaseMs` are already handed out. One that cannot
   * says none were, and the caller offers them itself.
   */
  openInterruptsOffering(inputs: NewInterrupt[]): Promise<{ interrupts: Interrupt[]; offered: OfferedCall[] }>;
  getInterrupt(id: string): Promise<Interrupt | null>;
  findInterrupt(runId: string, key: string): Promise<Interrupt | null>;
  /** Resolves an open interrupt. Null if it was not open — a replay or a race. */
  resolveInterrupt(
    id: string,
    resolution: Record<string, unknown>,
    resolvedBy: string | null,
    status?: 'resolved' | 'cancelled' | 'expired',
  ): Promise<Interrupt | null>;
  /** Writes into an open interrupt's payload without resolving it, and its hold where `hold` says. */
  patchInterruptPayload(id: string, patch: Record<string, unknown>, hold?: HoldPatch): Promise<Interrupt | null>;
  cancelOpenInterrupts(runId: string, reason: string): Promise<Interrupt[]>;
  listOpenInterruptsUnderRoot(rootRunId: string): Promise<Interrupt[]>;
  /**
   * Of `reservationIds`, those still held: by an open interrupt carrying the
   * reservation, or by the `run:admit` frame of a run not yet finished.
   */
  heldReservations(reservationIds: readonly string[]): Promise<Set<string>>;
  listOpenInterrupts(filter: {
    tenantId: string;
    kind?: Interrupt['kind'];
    /** `payload ->> key = value`, the shape the `interrupt_event` and `interrupt_group` indexes serve. */
    payloadEquals?: PayloadEquals;
    rootRunId?: string;
    /** Of runs in this group. */
    groupKey?: string;
  }): Promise<Interrupt[]>;

  // ── groups ──────────────────────────────────────────────────────────────
  touchGroup(tenantId: string, groupKey: string): Promise<void>;
  closeGroup(tenantId: string, groupKey: string): Promise<boolean>;
  getGroup(tenantId: string, groupKey: string): Promise<RunGroup | null>;
  /** Root runs under the key, counted by status. A status with none is absent. */
  countGroupRuns(tenantId: string, groupKey: string): Promise<Partial<Record<RunStatus, number>>>;
  /** Whether any root run under the key is still going. Stops at the first, where a count reads them all. */
  groupHasActiveRoots(tenantId: string, groupKey: string): Promise<boolean>;
  markGroupSettled(tenantId: string, groupKey: string): Promise<boolean>;

  // ── run controls ────────────────────────────────────────────────────────
  // A target is a tenant (`groupKey` null) or one run group in it: the roots
  // under the key and everything under them, which carry the same key.
  /**
   * Asks every unfinished run in the target to stop, as `cancel` asks one, in
   * one statement: due now, so the sweeper delivers what a wake loses. A run
   * already asked keeps its first reason. The runs asked, roots and children.
   */
  requestCancelIn(tenantId: string, groupKey: string | null, reason: string): Promise<Run[]>;
  /** Makes every unfinished run in the target due now. Their ids. */
  markDueIn(tenantId: string, groupKey: string | null): Promise<string[]>;

  // ── sweeper ─────────────────────────────────────────────────────────────
  /** `running` frames whose lease expired: a pod died mid-step. */
  expiredRunningFrames(now: Date, limit: number): Promise<Frame[]>;
  /** `running` frames a pod opened: what to reclaim once it has gone. */
  framesRunningOn(podId: string, limit: number): Promise<Frame[]>;
  /** Drops every run lease a pod holds, returning those runs, so a live pod can lease them now. */
  releaseRunsHeldBy(podId: string): Promise<string[]>;
  /** Open timers and deadlines that have come due. */
  dueInterrupts(now: Date, limit: number): Promise<Interrupt[]>;
  /**
   * Runs that should be moving and may have lost their wake: not terminal,
   * no live lease, and either nothing open or a `next_wake_at` in the past.
   */
  runsNeedingWake(now: Date, limit: number): Promise<Run[]>;
  /** Open groups nobody has touched, nor started a run under, since `before`. */
  staleOpenGroups(before: Date, limit: number): Promise<RunGroup[]>;
  /** Takes the sweep for `leaseMs`, or keeps it: true when this pod is the one to sweep now. */
  acquireSweepLease(podId: string, leaseMs: number): Promise<boolean>;
}

/** The payload fields an open interrupt is looked up by. A closed set: the key is written into the SQL. */
export interface PayloadEquals {
  key: 'event' | 'groupKey';
  value: string;
}

export interface ResolveInput {
  /** `handout`: the tool call hand-out the resolution is for, kept to tell a resent result from another's. */
  resolutions: readonly { id: string; resolution: Record<string, unknown>; handout?: number }[];
  resolvedBy: string | null;
  status?: 'resolved' | 'cancelled' | 'expired';
  /**
   * A tool result with nothing to check first: resolved only if the call is
   * this tenant's tool call, not waiting on an approval or a retry, and in a
   * run without a conversation. Otherwise nothing is resolved, and the caller
   * takes the long way.
   */
  plainToolCallOf?: string;
}

/**
 * Delayed wakes already scheduled, for a scheduler that cannot collapse
 * duplicates itself. `take` is true for the first caller with a key, on any
 * pod; the scheduler sends the wake only then.
 */
export interface WakeDedupe {
  take(key: string, dueAt: Date): Promise<boolean>;
  /** Gives a key back when its wake could not be sent, so a retry can take it. */
  release(key: string): Promise<void>;
  /** Forgets keys due before `before`. */
  prune(before: Date): Promise<number>;
}

export const WAKE_DEDUPE = Symbol('WakeDedupe');

/**
 * Which pods are following which runs, so a stream flush is only broadcast
 * when someone elsewhere is reading it. Entries expire unless heartbeated:
 * a pod that dies or a Lambda that freezes stops being counted on its own.
 */
export interface RunWatcherRegistry {
  /** Marks `runIds` as followed from `podId` for the next `ttlMs`, by the database's clock. */
  heartbeat(podId: string, runIds: string[], ttlMs: number): Promise<void>;
  release(podId: string, runIds: string[]): Promise<void>;
  /** The pods other than `podId` following any of `runIds` now. */
  watchersElsewhere(podId: string, runIds: string[]): Promise<string[]>;
  /** Forgets entries that lapsed. */
  prune(): Promise<number>;
}

export const RUN_WATCHER_REGISTRY = Symbol('RunWatcherRegistry');

export interface RunPatch {
  status?: RunStatus;
  output?: unknown;
  error?: Run['error'];
  conversationId?: string | null;
  turnsCompleted?: number;
  cancelRequestedAt?: Date | null;
  cancelReason?: string | null;
  nextWakeAt?: Date | null;
  startedAt?: Date | null;
  endedAt?: Date | null;
  metadata?: Record<string, unknown>;
}

export interface RunGroup {
  tenantId: string;
  groupKey: string;
  status: 'open' | 'closed';
  touchedAt: Date;
  closedAt: Date | null;
  settledAt: Date | null;
}

export const HARNESS_STORE = Symbol('HarnessStore');

/** A retried call's hold changing between attempts: its reservation cleared or taken again, its finished attempts kept. */
export interface HoldPatch {
  reservationId?: string | null;
  settledHolds?: SettledHold[];
}

/**
 * Where pauses live: in Redis when the state store is Redis, in Postgres's
 * `run_pause` otherwise, never both. A target is a tenant (`groupKey` null) or
 * one run group in it.
 */
export interface RunPauseStore {
  /** Pausing what is already paused keeps the pause it has. */
  pause(tenantId: string, groupKey: string | null, reason: string | null): Promise<RunPause>;
  /** False when it was not paused. */
  resume(tenantId: string, groupKey: string | null): Promise<boolean>;
  /** The tenant's pause and its groups'. */
  list(tenantId: string): Promise<RunPause[]>;
  /** Every tenant's: for a lease by the install's workers, which take any tenant's calls. */
  listAll(): Promise<RunPause[]>;
  /**
   * True when the pauses are rows the harness's queries can read, so a query
   * that hands out work checks them itself. False when callers read `list`
   * and pass the pauses in (`PauseCheck`).
   */
  readonly inSql: boolean;
}

export const RUN_PAUSE_STORE = Symbol('RunPauseStore');

/** For the in-memory world, which has neither Postgres nor Redis: nothing is ever paused. */
export class NoopRunPauseStore implements RunPauseStore {
  readonly inSql = false;
  async pause(): Promise<RunPause> {
    throw new Error('Pausing needs pauses in Postgres or Redis; the in-memory world has neither.');
  }
  async resume(): Promise<boolean> {
    return false;
  }
  async list(): Promise<RunPause[]> {
    return [];
  }
  async listAll(): Promise<RunPause[]> {
    return [];
  }
}

/**
 * How a query that hands out work leaves paused runs out: by reading
 * `run_pause` itself, or by these pauses, read beforehand: the tenant's, or
 * every tenant's for a lease across them.
 */
export type PauseCheck = { in: 'sql' } | { in: 'given'; pauses: readonly RunPause[] };

/**
 * How a run gets its next advance.
 *
 * This is the whole of what the harness asks of a durable-execution product:
 * deliver "advance run X", now or at a time, at least once, surviving the
 * pod that asked. RabbitMQ does it with a delay queue; Redis with a
 * sorted set of delayed wakes moved onto streams as they fall due; a local timer
 * does it for tests and single-pod deployments; the push scheduler hands it to
 * Lambda, Cloud Tasks or an HTTP broker.
 * Nothing about *what* an advance does is journalled anywhere but the store,
 * so swapping the adapter swaps nothing else.
 */
export interface ContinuationScheduler {
  wake(runId: string, options?: WakeOptions): Promise<void>;
  /** Runs the drain for one resource key: hands freed capacity to the steps parked on it, in fair order. */
  drain(resourceKey: string, options?: WakeOptions): Promise<void>;
  /**
   * This pod takes no more wakes; those it is handling finish. Sending
   * still works, so a run handed back on the way out is woken elsewhere.
   * Absent where delivery is not this pod's to stop, as with push.
   */
  stopReceiving?(): Promise<void>;
}

export interface WakeOptions {
  delayMs?: number;
  /**
   * Collapses duplicate schedules of the same future wake. Only for delayed
   * wakes aimed at one moment: an immediate wake is cheap to duplicate and
   * must never be collapsed, because the second one may carry the state
   * change the first one raced ahead of.
   */
  dedupeKey?: string;
  /** Where the wake goes in line; `ongoing` when absent. See `WakePriority`. */
  priority?: WakePriority;
}

/**
 * The order waiting advances are taken in, where the scheduler keeps a line
 * (local, RabbitMQ, Redis; not push):
 *
 * - `urgent`: a run the drain has just granted capacity to. Its reservation
 *   is taken and the limit's clock is running.
 * - `ongoing`: a run already under way, resolutions landing, timers, retries.
 * - `new`: a run's first advance.
 *
 * Runs under way finish before new ones start, so a burst of starts queues
 * behind them instead of every run getting partway and none finishing.
 */
export type WakePriority = 'urgent' | 'ongoing' | 'new';

export const CONTINUATION_SCHEDULER = Symbol('ContinuationScheduler');

/**
 * The adapter itself, for the module that starts and stops it. Everything
 * else injects `CONTINUATION_SCHEDULER`, which waits for the commit.
 */
export const SCHEDULER_ADAPTER = Symbol('SchedulerAdapter');

/**
 * The transcript, for agent and step runs.
 *
 * Messages are stored verbatim as `UIMessage`s and tool outcomes are written
 * into the assistant message's tool parts, so the stored history is always
 * what `convertToModelMessages` expects and what a stock `useChat` renders.
 */
export interface TranscriptStore {
  createConversation(input: {
    tenantId: string;
    conversationId?: string;
    system?: string | null;
    defaultModelId?: string | null;
    metadata?: Record<string, unknown>;
    /** The caller's own id for it. Given, this finds the conversation it already names rather than making a second. */
    externalId?: string | null;
  }): Promise<{ id: string; created: boolean }>;
  conversationExists(tenantId: string, conversationId: string): Promise<boolean>;
  /** Its approval override, null for none, in the one read `conversationExists` makes. Undefined: no such conversation. */
  conversationApprovals(tenantId: string, conversationId: string): Promise<ApprovalOverride | null | undefined>;
  /**
   * What a run starting on it needs of the row, in that one read: its
   * approval override, the plugins a message set, and its inbox's last seq
   * and how many of its messages are waiting. Undefined: no such conversation.
   */
  conversationForRun(
    tenantId: string,
    conversationId: string,
  ): Promise<{ approvals: ApprovalOverride | null; plugins: string[] | null; inboxSeq: number; inboxPending: number } | undefined>;
  /** False when there is no such conversation. */
  setConversationApprovals(tenantId: string, conversationId: string, override: ApprovalOverride | null): Promise<boolean>;
  /** The plugins the runs its messages start opt into, in place of their definition's; null for the definition's. False when there is no such conversation. */
  setConversationPlugins(tenantId: string, conversationId: string, plugins: string[] | null): Promise<boolean>;
  /** The conversation the caller's own id names, as `createConversation` recorded it. */
  conversationIdFor(tenantId: string, externalId: string): Promise<string | null>;
  getConversation(tenantId: string, conversationId: string): Promise<ConversationSummary | null>;
  messages(conversationId: string): Promise<UIMessage[]>;
  /**
   * What a prompt is rendered from: the live messages from the one the
   * latest summarize or truncate marker kept. `renderForModel` of these is
   * `renderForModel` of them all, without reading what that marker replaced.
   */
  modelMessages(conversationId: string): Promise<UIMessage[]>;
  /** Returns the position of the last message appended. */
  appendMessages(
    tenantId: string,
    conversationId: string,
    messages: UIMessage[],
    attemptId?: string | null,
  ): Promise<number>;
  /** The assistant message a step is building, as a crash floor. Returns its position. */
  snapshotAssistant(
    tenantId: string,
    conversationId: string,
    message: UIMessage,
    revision: number,
    status: 'streaming' | 'ready' | 'cancelled',
    attemptId: string | null,
  ): Promise<number>;
  /** Looks a message up by id, as stored. */
  message(conversationId: string, messageId: string): Promise<{ message: UIMessage; status: string } | null>;
  abandonMessage(conversationId: string, messageId: string): Promise<void>;
  /** Abandons every message whose id starts `idPrefix` that is still `streaming`: the partials of a turn that will not be retried. */
  abandonStreaming(conversationId: string, idPrefix: string): Promise<void>;
  /**
   * A turn's message, once its run will take it no further: unanswered tool
   * calls closed with `errorText` (`settleUnanswered`), and `streaming` made
   * `cancelled`. Nothing when there is no such message, or nothing to change.
   */
  settleTurn(conversationId: string, messageId: string, errorText: string): Promise<void>;
  /** Writes a tool outcome into the tool part that asked for it. */
  applyToolOutcome(
    conversationId: string,
    toolCallId: string,
    outcome:
      | { state: 'output-available'; output: unknown }
      | { state: 'output-error'; errorText: string }
      | { state: 'output-denied'; reason?: string },
  ): Promise<boolean>;
  /** Copies messages up to and including `position` into a new conversation. */
  fork(tenantId: string, conversationId: string, upToPosition: number): Promise<string>;
}

export interface ConversationSummary {
  id: string;
  externalId: string | null;
  system: string | null;
  defaultModelId: string | null;
  metadata: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
}

export const TRANSCRIPT_STORE = Symbol('TranscriptStore');

/** How a message sent to a conversation reaches a run: after the one going (`queue`), into it at its next turn (`steer`), or in place of it (`now`). */
export type InboxMode = SendMode;
export const INBOX_MODES: readonly InboxMode[] = ['queue', 'steer', 'now'];

export interface InboxMessage {
  id: string;
  tenantId: string;
  conversationId: string;
  seq: number;
  mode: InboxMode;
  key: string;
  /** The user message it becomes in the transcript, under its own id. */
  message: UIMessage;
  fromRunId: string | null;
  deliveredAt: Date | null;
  deliveredFrameId: string | null;
  createdAt: Date;
}

/**
 * Messages sent to a conversation that no run has taken yet. Only sends and
 * deliveries use it; nothing a run does on every step does.
 */
export interface ConversationInbox {
  /**
   * Takes the conversation's next seq and writes the message under it,
   * leaving the conversation's row locked until the transaction ends: that
   * lock is what puts sends in order, and a run starting from the inbox
   * takes it too. A key sent before returns that message, `created` false.
   * Null when there is no such conversation.
   */
  add(input: {
    id: string;
    tenantId: string;
    conversationId: string;
    mode: InboxMode;
    key: string;
    message: UIMessage;
    fromRunId: string | null;
  }): Promise<{ message: InboxMessage; created: boolean } | null>;
  /** Locks the conversation's row until the transaction ends, and says the highest seq waiting: 0 for nothing. */
  lockPending(conversationId: string): Promise<number>;
  /** What is waiting, in order. */
  pending(conversationId: string): Promise<InboxMessage[]>;
  /**
   * Marks delivered, by `frameId`, what a `deliver` step takes: waiting
   * messages up to `upToSeq`, only `steer` ones unless `all`, and anything an
   * earlier attempt of the same frame claimed. In seq order.
   */
  claim(conversationId: string, frameId: string, upToSeq: number, all: boolean): Promise<InboxMessage[]>;
  /** Deletes one that is still waiting. `delivered` when it was too late; null when there is no such message. */
  remove(conversationId: string, id: string): Promise<'removed' | 'delivered' | null>;
  /** Deletes everything waiting. How many. */
  drop(conversationId: string): Promise<number>;
}

export const CONVERSATION_INBOX = Symbol('ConversationInbox');

/**
 * Model turns kept to answer identical calls again, by tenant and key.
 * Postgres by default; anything with get, put-with-expiry and a sweep fits,
 * Redis included (whose own expiry makes `prune` a no-op).
 */
export interface LlmCache {
  /** A live entry, or null: missing and expired look the same. */
  get(tenantId: string, key: string, now: Date): Promise<CachedTurn | null>;
  put(tenantId: string, key: string, turn: CachedTurn, expiresAt: Date): Promise<void>;
  /** Deletes up to `limit` expired entries; how many went. */
  prune(now: Date, limit: number): Promise<number>;
}

export const LLM_CACHE = Symbol('LlmCache');

/**
 * The one network call. Everything the harness knows about a provider goes
 * through here, which is what makes a scripted implementation a complete test
 * double for the agent loop rather than a mock of one method.
 */
export interface ModelCaller {
  stream(request: ModelRequest): Promise<ModelStream>;
  /**
   * Whose key a call to `model` uses, resolved once for a step and handed to
   * `stream`: the claims and the call share it, so a step is metered against
   * the same payer it is billed to.
   */
  credential(tenantId: string, model: CatalogModel, run?: { runId: string; rootRunId: string }): Promise<CallCredential>;
}

export interface CallCredential {
  /** Decides whether the call draws on `platform::` capacity. */
  payer: 'tenant' | 'platform';
  /** The caller's own handle on the key, opaque to the harness. */
  handle?: unknown;
}

export interface ModelToolSchema {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}

export interface ModelRequest {
  tenantId: string;
  /** The id the turn asked for, which may be an alias of `model.id`. */
  modelId: string;
  model: CatalogModel;
  credential: CallCredential;
  system?: string;
  messages: UIMessage[];
  tools: ModelToolSchema[];
  settings?: {
    maxOutputTokens?: number;
    temperature?: number;
    topP?: number;
    providerOptions?: Record<string, Record<string, unknown>>;
  };
  /** When set, the model is asked for JSON matching this and the text is the JSON. */
  outputSchema?: Record<string, unknown>;
  /** The step asking: what a call handed to the caller opens its interrupt under. */
  origin: ModelCallOrigin;
  signal: AbortSignal;
}

export interface ModelCallOrigin {
  runId: string;
  rootRunId: string;
  frameId: string;
  frameKey: string;
}

export interface ModelUsage {
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadInputTokens: number;
  cacheWriteInputTokens: number;
}

export interface ModelStream {
  /** AI SDK UI message chunks, as they arrive. */
  chunks: AsyncIterable<import('ai').UIMessageChunk>;
  /** Settles after `chunks` is drained. */
  finish: Promise<{
    finishReason: 'stop' | 'length' | 'content-filter' | 'tool-calls' | 'error' | 'other';
    usage: ModelUsage;
    providerModelId: string;
    credentialSource: 'tenant' | 'platform';
  }>;
  /** How long the stream may say nothing before it counts as gone, when not the usual. */
  idleTimeoutMs?: number;
}

export const MODEL_CALLER = Symbol('ModelCaller');

/**
 * Where resource allocation plugs in. See `docs/metering.md`.
 *
 * A step with claims asks before it runs. `granted` means go, holding the
 * reservation until `settle` or `refund`; `wait` means the step parks on
 * the refusing key's queue until a drain grants it; `impossible` fails the
 * step terminally.
 *
 * The reservation id is a function of the frame attempt, so an attempt that
 * crashed after taking and is replayed finds its reservation already held.
 */
export interface ResourceGate {
  acquire(request: ResourceRequest): Promise<ResourceVerdict>;
  /**
   * `acquire` for each request in order, as one round trip where the gate
   * can, stopping after the first refused by `stopKey`: a prefix of
   * `requests`, a verdict each. A gate without it is asked one at a time.
   */
  acquireMany?(requests: readonly ResourceRequest[], stopKey: string): Promise<ResourceVerdict[]>;
  /**
   * `acquire`, unless someone is already queued on one of `keys`, in one
   * round trip where the gate can: then nothing is taken and the key is named.
   * A gate without it is asked about the queue first, then to acquire.
   */
  acquireUnlessQueued?(request: ResourceRequest, keys: readonly string[]): Promise<ResourceVerdict | { outcome: 'queued'; resourceKey: string }>;
  /**
   * Several steps' first asks, from one advance, booked as one: one time for
   * all, a reservation each (in `requests` order). Null when they cannot all
   * go together that way: nothing was taken, and each asks on its own. A
   * gate without it is asked one step at a time.
   */
  acquireTogether?(requests: readonly ResourceRequest[], keys: readonly string[]): Promise<{ notBefore: Date; reservationIds: string[] } | null>;
  /**
   * When a granted step, its booked time come, may send its work out: then,
   * or later when steps woken late have bunched up on its keys and it would
   * go out in a burst the booking never made. The same time on every ask
   * for one reservation. A gate without it sends work out at its booked time.
   */
  paceAt?(reservationId: string): Promise<Date>;
  /** `paceAt` for several, in one round trip where the gate can, placed in the order given. */
  paceAtMany?(reservationIds: readonly string[]): Promise<Date[]>;
  /**
   * `usage` null: nothing reported, so each claim settles at its estimate.
   * Resolves with the keys capacity came back on, where the gate can tell;
   * with nothing, every key is taken to have had some.
   */
  settle(reservationId: string, claims: readonly ResourceClaim[], usage: Usage | null): Promise<readonly string[] | void>;
  /** The work never happened. */
  refund(reservationId: string): Promise<void>;
  /** Reservations past their lease with nothing settled, oldest first: the sweeper's candidates. */
  listLapsed(limit: number): Promise<LapsedReservation[]>;
  /** Another lease, for one still legitimately held: a tool call still leased, a workflow still running. */
  renew(reservationId: string): Promise<void>;
  /** Gives back what a reservation nobody will settle took. A settle that turns up later is still charged, with decay. */
  lapse(reservationId: string): Promise<void>;
  /** Forgets reservations settled before `settledBefore`, up to `limit`. A gate that keeps none has nothing to do. */
  prune?(settledBefore: Date, limit: number): Promise<number>;
  /** The unsettled reservation a frame's current attempt took, with its keys; null if it took none or has settled. */
  openReservation(frame: Frame): Promise<LapsedReservation | null>;
}

export interface LapsedReservation {
  reservationId: string;
  keys: string[];
}

/** What a gate needs of the step asking: who, which attempt (its reservation id), and what kind of work. */
export interface ResourceRequest {
  run: Pick<Run, 'id' | 'tenantId'>;
  frame: Pick<Frame, 'id' | 'attempt' | 'kind'>;
  claims: readonly ResourceClaim[];
}

export type ResourceVerdict =
  /** Booked: the work may start at `notBefore`, which may be now or in the past. */
  | { outcome: 'granted'; reservationId: string; notBefore: Date }
  /** Not booked: past a key's horizon, or a concurrency key full. The step parks; worth asking again at `readyAt`. */
  | { outcome: 'parked'; readyAt: Date; resourceKey: string }
  | { outcome: 'impossible'; resourceKey: string; message: string };

export const RESOURCE_GATE = Symbol('ResourceGate');

export class NoopResourceGate implements ResourceGate {
  async acquire(): Promise<ResourceVerdict> {
    return { outcome: 'granted', reservationId: 'noop', notBefore: new Date(0) };
  }
  async settle(): Promise<void> {}
  async refund(): Promise<void> {}
  async listLapsed(): Promise<LapsedReservation[]> {
    return [];
  }
  async renew(): Promise<void> {}
  async lapse(): Promise<void> {}
  async openReservation(): Promise<LapsedReservation | null> {
    return null;
  }
}

export interface WaiterWindow {
  perTenant: number;
  total: number;
}

/** A step about to park, as the queue is told of it before its interrupt opens. */
export interface ParkingWaiter {
  interruptId: string;
  resourceKey: string;
  runId: string;
  rootRunId: string;
  tenantId: string;
  frameId: string;
  claims: ResourceClaim[];
  priority: number;
  /** Known when the parking run is the root; a child's store looks its root up. */
  root: { createdAt: Date; firstGrantedAt: Date | null } | null;
  parkedAt: Date;
}

/**
 * The queue state behind the drain. The waiters themselves are the open
 * `resource` interrupts, found by the key in their payload; this holds what
 * is per key rather than per waiter: when to drain next, who is draining,
 * and the fair-queuing tags.
 *
 * A store that keeps its own index of the waiters (Redis) is told of each
 * one: `addWaiter` before its interrupt opens, so a crash between the two
 * leaves an entry with no interrupt (which `waiters` drops) rather than an
 * interrupt the index never had; `removeWaiters` once it closes; `moveWaiter`
 * when the drain sends it to another key. The interrupts stay the truth. A
 * store that reads the interrupts themselves (Postgres) does nothing for
 * these.
 */
export interface ResourceQueueStore {
  addWaiter(waiter: ParkingWaiter): Promise<void>;
  /**
   * The sweeper's call, each sweep: an index that may have lost entries
   * (Redis restarted or failed over) puts back every open waiter it lacks.
   * How many it put back. Left out where the interrupts are the index.
   */
  reconcile?(now: Date): Promise<number>;
  /**
   * Their tenant or group resumed: an index that dropped these waiters while they were
   * paused puts back those still open. Left out where the interrupts are the index.
   */
  readmit?(interruptIds: readonly string[]): Promise<void>;
  /** Ids that are not waiters are passed over, so a caller need not sort its closed interrupts first. */
  removeWaiters(interruptIds: readonly string[]): Promise<void>;
  moveWaiter(interruptId: string, resourceKey: string): Promise<void>;
  /**
   * Makes sure the key has a queue row. `drainAt` pulls its next drain
   * earlier, never later. While a drain holds the key, asks it to go round
   * once more so it sees the newcomer.
   */
  enqueue(resourceKey: string, drainAt: Date | null, now: Date): Promise<void>;
  /**
   * A newcomer behind waiters already parked: the key has its row and a
   * drain coming, so all that is left is asking a drain mid-pass to go round
   * once more. Writes only when one is and hasn't been asked yet; a burst of
   * steps queueing on one key would otherwise all write its one row.
   */
  nudge(resourceKey: string, now: Date): Promise<void>;
  /** The drain lease. Null when another drain holds it, which is then asked to go round once more. */
  acquireDrainLease(resourceKey: string, leasedBy: string, now: Date, leaseUntil: Date): Promise<QueueTags | null>;
  /** Moves a held lease on to `leaseUntil`. False when the key is no longer `leasedBy`'s. */
  renew(resourceKey: string, leasedBy: string, leaseUntil: Date): Promise<boolean>;
  /** Writes the tags back and lets go. `drainRequested` when someone asked for another pass meanwhile. */
  release(resourceKey: string, leasedBy: string, tags: QueueTags, nextDrainAt: Date | null): Promise<{ drainRequested: boolean }>;
  /**
   * Steps parked on the key: each tenant's first `perTenant` in its own
   * order (`compareWithinTenant`), then cut to `total` taking every tenant's
   * first before anyone's second, lowest finish tag first. A tenant's backlog
   * can't crowd another tenant out of the window. Oldest first.
   *
   * Steps of paused runs are left out before the cut, so a paused group's
   * backlog can't hold its own tenant's other runs out of the window either.
   * An index that cuts first (Redis) drops them from itself as it finds
   * them, which keeps them out of the next window, and `readmit` puts them back.
   */
  waiters(resourceKey: string, window: WaiterWindow): Promise<Waiter[]>;
  /** Of `keys`, the ones with a step parked on them. */
  keysWithWaiters(keys: readonly string[]): Promise<string[]>;
  /** Keys whose next drain is due, or whose drain died holding them. */
  dueDrains(now: Date, limit: number): Promise<string[]>;
  /**
   * Forgets keys untouched since `idleBefore` with no waiter, no lease and no
   * drain booked, and their tenants' tags with them: an idle key starts its
   * fair queue over, the same for everyone. Up to `limit`.
   */
  pruneIdle(idleBefore: Date, limit: number): Promise<number>;
  /** Stamps each root's first grant, once; the deep-before-wide order reads it. */
  markGranted(rootRunIds: readonly string[], at: Date): Promise<void>;
  /** Steps parked on any key, by the key's owner kind, for the queue-depth gauge. */
  depth(): Promise<{ tenant: number; platform: number }>;
}

export const RESOURCE_QUEUE_STORE = Symbol('ResourceQueueStore');

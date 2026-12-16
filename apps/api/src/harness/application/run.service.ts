import { Inject, Injectable, Logger } from '@nestjs/common';
import { normalizedOverride } from '../domain/approval.js';
import { CompactionService } from './compaction.js';
import { PLUGIN_REGISTRY, PluginRegistry } from '../../plugins/application/plugin-registry.js';
import {
  RUN_PRIORITY,
  type AgentDefinition,
  type ApprovalOverride,
  type ProcessDefinition,
  type RunApprovals,
  type RunGroupSummary,
  type RunTrigger,
  type UIMessage,
  type WorkflowDefinition,
} from '@junction/shared/v1';
import {
  canonicalHash,
  CLOCK,
  ConflictingState,
  DefinitionInvalid,
  InvariantViolation,
  NotFound,
  RunId,
  type Clock,
} from '../../kernel/index.js';
import { isTerminalFrame } from '../domain/frame.js';
import { StepKinds } from '../domain/orchestrator.js';
import { callerMetadata, FROM_INBOX, INBOX_AFTER, isBuiltinProcess, isTerminalRun, pausedBy, processOf, type Run, type RunFilter } from '../domain/run.js';
import { definitionProblems, startProblems } from '../domain/definition.js';
import { EVENT_PUBLISHER, type EventPublisher } from '../../event-bus/application/event-bus.js';
import { cancelRequestedEvent, runEvent } from './events.js';
import type { ChildRunStarter } from './interrupt.service.js';
import {
  CONTINUATION_SCHEDULER,
  HARNESS_STORE,
  RUN_PAUSE_STORE,
  TRANSCRIPT_STORE,
  type ContinuationScheduler,
  type HarnessStore,
  type RunGroup,
  type RunPauseStore,
  type TranscriptStore,
} from './ports.js';

export interface StartRunInput {
  tenantId: string;
  definition: ProcessDefinition;
  input?: unknown;
  conversationId?: string;
  groupKey?: string;
  idempotencyKey?: string;
  trigger?: RunTrigger;
  priority?: number;
  metadata?: Record<string, unknown>;
  toolQueue?: string;
  /** The run's own approval override from its first step: a chat message's `approvals.run`. */
  approvals?: ApprovalOverride;
  /** Junction's own process, whose name is a reserved `junction.` one. Never from a caller. */
  builtin?: boolean;
}

/** Many runs of one definition: what they share, and what each has of its own. */
export interface StartManyInput extends Omit<StartRunInput, 'input' | 'idempotencyKey' | 'conversationId'> {
  runs: { input?: unknown; idempotencyKey?: string; metadata?: Record<string, unknown> }[];
}

/**
 * Starting, stopping and copying runs. The harness moves them; this is what
 * a caller — or an executor spawning a child — asks for one.
 */
@Injectable()
export class RunService implements ChildRunStarter {
  private readonly logger = new Logger(RunService.name);

  constructor(
    @Inject(HARNESS_STORE) private readonly store: HarnessStore,
    @Inject(CONTINUATION_SCHEDULER) private readonly scheduler: ContinuationScheduler,
    @Inject(TRANSCRIPT_STORE) private readonly transcript: TranscriptStore,
    @Inject(EVENT_PUBLISHER) private readonly events: EventPublisher,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(RUN_PAUSE_STORE) private readonly pauses: RunPauseStore,
    private readonly compaction: CompactionService,
    @Inject(PLUGIN_REGISTRY) private readonly plugins: PluginRegistry,
  ) {}

  async start(input: StartRunInput): Promise<{ run: Run; created: boolean }> {
    checkStart(input);
    const idempotencyHash = input.idempotencyKey ? startRequestHash(input, canonicalHash(input.definition)) : null;
    // A repeat is caught by the insert itself, on the unique index, and
    // checked against its request below. An agent's is looked up first:
    // starting one writes its transcript, which a repeat must not do twice.
    if (input.idempotencyKey && input.definition.kind === 'agent') {
      const existing = await this.findByIdempotencyKey(input.tenantId, input.idempotencyKey);
      if (existing) return { run: sameRequest(existing, idempotencyHash), created: false };
    }

    const definition = await this.resolved(input.tenantId, input.definition, async () => input.metadata ?? {});
    const { id: conversationId, approvals: conversationApprovals, inboxSeq } = await this.conversationFor(input);
    const approvals = runApprovals(input.approvals ?? null, conversationApprovals);
    const id = RunId.create().value;
    const { run, created } = await this.store.createRun({
      id,
      tenantId: input.tenantId,
      ...processOf(definition),
      definition,
      input: input.input ?? null,
      groupKey: input.groupKey ?? null,
      idempotencyKey: input.idempotencyKey ?? null,
      idempotencyHash,
      trigger: input.trigger ?? 'api',
      priority: input.priority ?? RUN_PRIORITY.default,
      conversationId,
      // Messages sent to the conversation and still waiting are this run's to take.
      metadata: inboxSeq > 0 ? { ...input.metadata, [FROM_INBOX]: true } : (input.metadata ?? {}),
      toolQueue: input.toolQueue ?? null,
      approvals,
      ...(inboxSeq > 0 ? { inboxSeq } : {}),
    });
    if (created) {
      await this.announce(run);
      // Behind runs already under way: a burst of starts waits its turn.
      await this.scheduler.wake(run.id, { priority: 'new' });
      return { run, created };
    }
    // Lost a race to a start with the same key.
    return { run: sameRequest(run, idempotencyHash), created };
  }

  /**
   * `start` for each of many runs of one definition, in their order: the
   * definition checked, resolved and hashed once, the runs written in one
   * statement, their `run.created` in one publish. An agent's go one at a
   * time, as each writes a conversation of its own. A key already used for a
   * different request is a 409 for the whole call, after the others are
   * written: sending it again with the same keys starts nothing twice.
   */
  async startMany(request: StartManyInput): Promise<{ run: Run; created: boolean }[]> {
    const { runs, ...shared } = request;
    if (shared.definition.kind === 'agent') {
      const started: { run: Run; created: boolean }[] = [];
      for (const one of runs) started.push(await this.start({ ...shared, ...one, metadata: one.metadata ?? shared.metadata }));
      return started;
    }
    checkStart(shared);
    const definitionHash = canonicalHash(shared.definition);
    const definition = await this.resolved(shared.tenantId, shared.definition, async () => shared.metadata ?? {});
    const hashes = runs.map((one) => (one.idempotencyKey ? startRequestHash({ ...shared, ...one, metadata: one.metadata ?? shared.metadata }, definitionHash) : null));
    const results = await this.store.createRuns(
      runs.map((one, index) => ({
        id: RunId.create().value,
        tenantId: shared.tenantId,
        ...processOf(definition),
        definition,
        input: one.input ?? null,
        groupKey: shared.groupKey ?? null,
        idempotencyKey: one.idempotencyKey ?? null,
        idempotencyHash: hashes[index] ?? null,
        trigger: shared.trigger ?? 'api',
        priority: shared.priority ?? RUN_PRIORITY.default,
        conversationId: null,
        metadata: one.metadata ?? shared.metadata ?? {},
        toolQueue: shared.toolQueue ?? null,
      })),
    );
    const created = results.flatMap((result) => (result.created ? [result.run] : []));
    if (created.length > 0) {
      try {
        await this.events.publish(created.map((run) => runEvent(run, 'created')));
      } catch (error) {
        this.logger.warn(`Could not publish run.created for ${created.length} runs: ${String(error)}`);
      }
      await Promise.all(created.map((run) => this.scheduler.wake(run.id, { priority: 'new' })));
    }
    return results.map((result, index) => (result.created ? result : { run: sameRequest(result.run, hashes[index] ?? null), created: false }));
  }

  /**
   * A child of a running step: a sub-agent a model called, an agent node in a
   * workflow. Idempotent on the child id, which the parent frame derived, so a
   * frame that is retried after creating its child finds it rather than
   * spawning a twin.
   */
  async startChild(
    parent: Run,
    spec: {
      childRunId: string;
      parentInterruptId: string;
      agent: Omit<AgentDefinition, 'kind'> | null;
      workflow: Omit<WorkflowDefinition, 'kind'> | null;
      input: unknown;
    },
  ): Promise<Run> {
    const existing = await this.store.getRun(spec.childRunId);
    if (existing) return existing;

    const requested: ProcessDefinition = spec.agent
      ? { kind: 'agent', ...spec.agent }
      : { kind: 'workflow', ...(spec.workflow as Omit<WorkflowDefinition, 'kind'>) };
    // Its name was checked with its parent's definition, or derived: an llm node's is `<workflow>.<nodeId>`.
    validateDefinition(requested, { builtin: true });
    // A child's own metadata is only `parentRunId`; the caller's is on the root.
    const definition = await this.resolved(parent.tenantId, requested, async () =>
      parent.rootRunId === parent.id ? parent.metadata : ((await this.store.getRun(parent.rootRunId))?.metadata ?? {}),
    );

    let conversationId: string | null = null;
    if (definition.kind === 'agent') {
      const created = await this.transcript.createConversation({
        tenantId: parent.tenantId,
        system: definition.system ?? null,
        defaultModelId: definition.model,
        metadata: { parentRunId: parent.id },
      });
      conversationId = created.id;
      await this.transcript.appendMessages(parent.tenantId, conversationId, [
        promptMessage(spec.input, `${spec.childRunId}:prompt`),
      ]);
    }

    const { run, created } = await this.store.createRun({
      id: spec.childRunId,
      tenantId: parent.tenantId,
      ...processOf(definition),
      definition,
      input: spec.input ?? null,
      parentRunId: parent.id,
      parentInterruptId: spec.parentInterruptId,
      rootRunId: parent.rootRunId,
      depth: parent.depth + 1,
      trigger: parent.trigger,
      priority: parent.priority,
      groupKey: parent.groupKey,
      conversationId,
      metadata: { parentRunId: parent.id },
      // A sub-agent's tools go where its parent's do.
      toolQueue: parent.toolQueue,
    });
    if (created) await this.announce(run);
    await this.scheduler.wake(run.id);
    return run;
  }

  async get(tenantId: string, runId: string): Promise<Run> {
    const run = await this.store.getRun(runId);
    if (!run || run.tenantId !== tenantId) throw new NotFound('run', runId);
    return run;
  }

  async list(tenantId: string, filter: RunFilter): Promise<Run[]> {
    return this.store.listRuns(tenantId, { ...filter, limit: filter.limit ?? 50 });
  }

  async frames(tenantId: string, runId: string) {
    await this.get(tenantId, runId);
    return this.store.listFrames(runId);
  }

  async children(tenantId: string, runId: string): Promise<Run[]> {
    await this.get(tenantId, runId);
    return this.store.listChildRuns(runId);
  }

  /**
   * Asks a run to stop. A step in flight is aborted on whichever pod runs it,
   * through `run.cancel_requested`; the harness does the rest on its next
   * loop: it cancels what is open and finalises. Children are asked the same way, recursively, so a cancelled
   * parent does not leave sub-agents running for nobody.
   */
  async cancel(tenantId: string, runId: string, reason = 'cancelled by caller'): Promise<Run> {
    const run = await this.get(tenantId, runId);
    if (isTerminalRun(run.status)) return run;
    if (!run.cancelRequestedAt) {
      // Due now as well, so a cancel whose wake is lost is the sweeper's to deliver.
      const requested = await this.store.updateRun(runId, { cancelRequestedAt: this.clock.now(), cancelReason: reason, nextWakeAt: this.clock.now() });
      await this.events.publish([cancelRequestedEvent(requested ?? { ...run, cancelReason: reason })]);
    }
    for (const child of await this.store.listChildRuns(runId)) {
      await this.cancel(tenantId, child.id, reason);
    }
    await this.scheduler.wake(runId);
    return (await this.store.getRun(runId)) ?? run;
  }

  /** The caller says it has sent its last run. Lets the group settle. */
  async closeGroup(tenantId: string, groupKey: string): Promise<RunGroupSummary> {
    await this.store.touchGroup(tenantId, groupKey);
    await this.store.closeGroup(tenantId, groupKey);
    return this.groupSummary(tenantId, groupKey);
  }

  async touchGroup(tenantId: string, groupKey: string): Promise<void> {
    await this.store.touchGroup(tenantId, groupKey);
  }

  /** Paused by its tenant's pause or its group's. */
  async isPaused(run: Run): Promise<boolean> {
    return pausedBy(await this.pauses.list(run.tenantId), run.groupKey) !== null;
  }

  /** `group` when the caller has already read it. */
  async groupSummary(tenantId: string, groupKey: string, group?: RunGroup): Promise<RunGroupSummary> {
    const found = group ?? (await this.store.getGroup(tenantId, groupKey));
    if (!found) throw new NotFound('run group', groupKey);
    const counts = Object.entries(await this.store.countGroupRuns(tenantId, groupKey)) as [Run['status'], number][];
    const sum = (match: (status: Run['status']) => boolean) =>
      counts.reduce((total, [status, n]) => (match(status) ? total + n : total), 0);
    const active = sum((status) => !isTerminalRun(status));
    return {
      groupKey,
      status: found.status,
      paused: pausedBy(await this.pauses.list(tenantId), groupKey) !== null,
      total: sum(() => true),
      completed: sum((status) => status === 'completed'),
      failed: sum((status) => status === 'failed'),
      cancelled: sum((status) => status === 'cancelled'),
      active,
      settled: found.status === 'closed' && active === 0,
    };
  }

  /**
   * A new run that begins where an old one was.
   *
   * Frames up to `fromSeq` are copied as completed under their original keys,
   * so the orchestrator sees the same recorded past and plans the step after it.
   * For an agent the transcript is forked at the position the last kept turn
   * reached, so the replay cannot see messages the discarded turns wrote.
   * Anything the original was waiting on is not carried over: a replay asks
   * again.
   */
  async replayFrom(
    tenantId: string,
    runId: string,
    fromSeq: number,
    definition?: ProcessDefinition,
  ): Promise<Run> {
    const source = await this.get(tenantId, runId);
    if (!isTerminalRun(source.status)) {
      throw new ConflictingState('Only a finished run can be replayed. Cancel it first.');
    }
    const next = definition ?? source.definition;
    if (next.kind !== source.definition.kind) {
      throw new InvariantViolation(`A replay keeps its kind: ${source.definition.kind}, not ${next.kind}`);
    }
    const process = processOf(next);
    validateDefinition(next, { builtin: isBuiltinProcess(source.processName) && process.processName === source.processName });

    const frames = (await this.store.listFrames(runId)).filter(
      (frame) => frame.seq <= fromSeq && frame.status === 'completed',
    );

    let conversationId: string | null = null;
    if (source.conversationId) {
      const lastTurn = [...frames].reverse().find((frame) => frame.kind === StepKinds.llm);
      const position = (lastTurn?.output as { position?: number } | null)?.position ?? Number.MAX_SAFE_INTEGER;
      conversationId = await this.transcript.fork(tenantId, source.conversationId, position);
    }

    const id = RunId.create().value;
    const { run } = await this.store.createRun({
      id,
      tenantId,
      ...process,
      definition: next,
      input: source.input,
      groupKey: source.groupKey,
      trigger: source.trigger,
      priority: source.priority,
      conversationId,
      metadata: { ...source.metadata, replayOf: source.id, replayFromSeq: fromSeq },
      toolQueue: source.toolQueue,
    });

    for (const frame of frames) {
      // Interrupt-bearing frames are not copied as done: their resolution lived in
      // the old run's interrupts, and the replay must ask again.
      const output = frame.output as { kind?: string; interruptIds?: string[] } | null;
      if (output && (output.kind === 'interrupt' || Array.isArray(output.interruptIds))) break;
      const { frame: copy } = await this.store.openFrame({
        runId: id,
        tenantId,
        key: frame.key,
        kind: frame.kind,
        input: frame.input,
        leaseMs: 0,
      });
      await this.store.finishFrame(copy.id, { status: 'completed', output: frame.output });
    }

    await this.announce(run);
    await this.scheduler.wake(run.id, { priority: 'new' });
    return run;
  }

  private async announce(run: Run): Promise<void> {
    try {
      await this.events.publish([runEvent(run, 'created')]);
    } catch (error) {
      this.logger.warn(`Could not publish run.created for ${run.id}: ${String(error)}`);
    }
  }

  async activeRunForConversation(conversationId: string): Promise<Run | null> {
    const runs = await this.store.listRunsForConversation(conversationId);
    return runs.find((run) => !isTerminalRun(run.status)) ?? null;
  }

  private async findByIdempotencyKey(tenantId: string, key: string): Promise<Run | null> {
    return this.store.findRunByIdempotencyKey(tenantId, key);
  }

  /**
   * The definition as the run will carry it: compaction resolved against the
   * tenant's policies and the model, and the plugins it names replaced by
   * what the deployment defines them as, so editing either later changes
   * runs started afterwards and not this one. `rootMetadata` is read only
   * when there are plugins, for a cache plugin's scope.
   */
  private async resolved(tenantId: string, definition: ProcessDefinition, rootMetadata: () => Promise<Record<string, unknown>>): Promise<ProcessDefinition> {
    const compacted = await this.compaction.resolve(tenantId, definition);
    if (compacted.kind !== 'agent') return compacted;
    return this.plugged(tenantId, compacted, compacted.plugins ?? [], rootMetadata);
  }

  /**
   * `names` as the deployment defines them now, in place of whatever the
   * definition carried. Its own `plugins` are left as they are, so a
   * conversation's plugins can stand in for them and later step aside.
   */
  private async plugged(
    tenantId: string,
    definition: AgentDefinition,
    names: readonly string[],
    rootMetadata: () => Promise<Record<string, unknown>>,
  ): Promise<AgentDefinition> {
    const { resolvedPlugins: _before, ...rest } = definition;
    if (names.length === 0) return rest;
    return { ...rest, resolvedPlugins: this.plugins.resolve(tenantId, names, await rootMetadata()) };
  }

  /** A 422 for names the deployment does not define, or two of a kind: for plugins a message sets ahead of the runs that use them. */
  checkPlugins(tenantId: string, names: unknown): void {
    if (!Array.isArray(names) || names.some((name) => typeof name !== 'string')) {
      throw new InvariantViolation('`plugins` is a list of the deployment\'s plugin names, or null.');
    }
    this.plugins.resolve(tenantId, names, {});
  }

  /**
   * A run for its conversation's inbox: started by a send when nothing was
   * going, or as the follow-up to the run that just ended. Its first turn
   * takes every message waiting, up to `inboxSeq`. Idempotent on `id`, which
   * the caller derives, so a send retried or a finalize repeated starts one.
   *
   * `after`, the run before it on the conversation: its definition is taken
   * as it was stored, already checked, and its queue, priority and the
   * metadata its caller set with it. A `definition` sent with the message is
   * checked and resolved as a start's is. Either way the plugins are
   * resolved for this run: the conversation's, once a message has set them,
   * in place of the definition's.
   */
  async startFromInbox(spec: {
    id: string;
    tenantId: string;
    conversationId: string;
    inboxSeq: number;
    definition?: ProcessDefinition;
    after: Run | null;
  }): Promise<{ run: Run; created: boolean }> {
    const found = await this.transcript.conversationForRun(spec.tenantId, spec.conversationId);
    if (!found) throw new NotFound('conversation', spec.conversationId);
    const metadata = callerMetadata(spec.after?.metadata);
    let base: ProcessDefinition;
    if (spec.definition) {
      validateDefinition(spec.definition);
      base = await this.resolved(spec.tenantId, spec.definition, async () => metadata);
    } else if (spec.after) {
      base = spec.after.definition;
    } else {
      throw new InvariantViolation('Nothing has run on this conversation yet: send the agent `definition` with the message.');
    }
    if (base.kind !== 'agent') throw new InvariantViolation(`A ${base.kind} run has no conversation.`);
    // Resolved again every time: the run before may have run under plugins a message has since set back to null.
    const definition = await this.plugged(spec.tenantId, base, found.plugins ?? base.plugins ?? [], async () => metadata);
    const { run, created } = await this.store.createRun({
      id: spec.id,
      tenantId: spec.tenantId,
      ...processOf(definition),
      definition,
      input: null,
      trigger: spec.after?.trigger ?? 'api',
      priority: spec.after?.priority ?? RUN_PRIORITY.default,
      conversationId: spec.conversationId,
      metadata: { ...metadata, [FROM_INBOX]: true, ...(spec.after ? { [INBOX_AFTER]: spec.after.id } : {}) },
      toolQueue: spec.after?.toolQueue ?? null,
      approvals: runApprovals(null, found.approvals),
      inboxSeq: spec.inboxSeq,
    });
    if (created) {
      await this.announce(run);
      await this.scheduler.wake(run.id, { priority: 'new' });
    }
    return { run, created };
  }

  private async conversationFor(input: StartRunInput): Promise<{ id: string | null; approvals: ApprovalOverride | null; inboxSeq: number }> {
    const definition = input.definition;
    if (definition.kind === 'agent' && definition.compact === 'now') {
      // Compacts a conversation that exists; never makes one, nor adds to it.
      if (!input.conversationId) throw new InvariantViolation('Compacting now needs the conversation to compact: `conversationId`.');
      if (input.input !== undefined && input.input !== null) throw new InvariantViolation('Compacting now takes no input.');
      if (!(await this.transcript.conversationExists(input.tenantId, input.conversationId))) {
        throw new NotFound('conversation', input.conversationId);
      }
      return { id: input.conversationId, approvals: null, inboxSeq: 0 };
    }
    if (definition.kind !== 'agent') {
      if (input.conversationId) {
        throw new InvariantViolation(`A ${definition.kind} run has no conversation`);
      }
      return { id: null, approvals: null, inboxSeq: 0 };
    }

    // Its override and what is waiting in its inbox come with the read that
    // finds it: the run starts under the one and takes the other.
    let approvals: ApprovalOverride | null = null;
    let inboxSeq = 0;
    if (input.conversationId) {
      const found = await this.transcript.conversationForRun(input.tenantId, input.conversationId);
      if (found === undefined) throw new NotFound('conversation', input.conversationId);
      approvals = found.approvals;
      if (found.inboxPending > 0) inboxSeq = found.inboxSeq;
    }
    const { id } = input.conversationId
      ? { id: input.conversationId }
      : await this.transcript.createConversation({
          tenantId: input.tenantId,
          system: definition.system ?? null,
          defaultModelId: definition.model,
        });

    const messages = messagesFrom(input.input);
    if (messages.length > 0) await this.transcript.appendMessages(input.tenantId, id, messages);
    return { id, approvals, inboxSeq };
  }
}

/**
 * What a start asked for, defaults filled in, so leaving a field out and
 * sending its default are the same request. The definition as sent, not as
 * resolved: a tenant changing its compaction policy between two retries has
 * not changed what the caller asked for. The definition by its own hash, so
 * many runs of one definition hash it once.
 */
function startRequestHash(input: StartRunInput, definitionHash: string): string {
  return canonicalHash({
    definition: definitionHash,
    input: input.input ?? null,
    conversationId: input.conversationId ?? null,
    groupKey: input.groupKey ?? null,
    trigger: input.trigger ?? 'api',
    priority: input.priority ?? RUN_PRIORITY.default,
    metadata: input.metadata ?? {},
    toolQueue: input.toolQueue ?? null,
  });
}

/** What a start must have right before anything is written: a valid definition, priority and queue. */
/** A root's overrides as it starts: its own, from the request, and its conversation's. Null for neither. */
function runApprovals(own: ApprovalOverride | null, conversation: ApprovalOverride | null): RunApprovals | null {
  const run = normalizedOverride(own);
  const fromConversation = normalizedOverride(conversation);
  if (!run && !fromConversation) return null;
  return { ...(run ? { run } : {}), ...(fromConversation ? { conversation: fromConversation } : {}) };
}

function checkStart(input: Pick<StartRunInput, 'definition' | 'priority' | 'toolQueue' | 'builtin' | 'approvals'>): void {
  validateDefinition(input.definition, { builtin: input.builtin === true });
  const problems = startProblems(input);
  if (problems.length > 0) throw new InvariantViolation(`${problems.join('; ')}.`);
}

/** The run a key already names, if this is the request it was first used for. A run from before hashes were kept is taken as it is. */
function sameRequest(run: Run, hash: string | null): Run {
  if (run.idempotencyHash !== null && hash !== null && run.idempotencyHash !== hash) {
    throw new ConflictingState(`The idempotency key "${run.idempotencyKey}" was already used for a different request, by run ${run.id}.`);
  }
  return run;
}

/** `{ prompt }`, `{ messages }`, a string, or a list of messages — all accepted. */
export function messagesFrom(input: unknown): UIMessage[] {
  if (input === null || input === undefined) return [];
  if (typeof input === 'string') return [promptMessage(input)];
  if (Array.isArray(input)) return input.filter(isUiMessage);
  if (typeof input === 'object') {
    const record = input as Record<string, unknown>;
    if (Array.isArray(record.messages)) return record.messages.filter(isUiMessage);
    if (typeof record.prompt === 'string') return [promptMessage(record.prompt)];
  }
  return [];
}

function isUiMessage(value: unknown): value is UIMessage {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as { id?: unknown }).id === 'string' &&
    typeof (value as { role?: unknown }).role === 'string' &&
    Array.isArray((value as { parts?: unknown }).parts)
  );
}

export function promptMessage(input: unknown, id = `msg_${crypto.randomUUID()}`): UIMessage {
  const text =
    typeof input === 'string'
      ? input
      : input && typeof input === 'object' && typeof (input as { prompt?: unknown }).prompt === 'string'
        ? (input as { prompt: string }).prompt
        : JSON.stringify(input ?? null);
  return { id, role: 'user', parts: [{ type: 'text', text }] };
}

/** Refuses a definition that cannot run before a row is written for it. See `definitionProblems`. */
export function validateDefinition(definition: ProcessDefinition, options: { builtin?: boolean } = {}): void {
  const problems = definitionProblems(definition, options);
  if (problems.length > 0) throw new DefinitionInvalid(problems);
}

export { isTerminalFrame };

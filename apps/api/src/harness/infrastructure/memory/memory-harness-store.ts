import type { ApprovalOverride, RunApprovals } from '@junction/shared/v1';
import { FrameId, InterruptId, type Clock } from '../../../kernel/index.js';
import { overridesSay } from '../../domain/approval.js';
import { FrameKeys, isTerminalFrame, type FinishFrame, type Frame, type FrameFence, type OpenFrame, type PlannedFrame } from '../../domain/frame.js';
import type { Interrupt, NewInterrupt, OfferedCall } from '../../domain/interrupt.js';
import { isTerminalRun, type NewRun, type Run, type RunFilter, type RunStatus } from '../../domain/run.js';
import type { HarnessStore, HoldPatch, PayloadEquals, ResolveInput, RunGroup, RunPatch } from '../../application/ports.js';

/**
 * The store without a database.
 *
 * Honest about what it is for: the test suite, and a single-pod run of
 * the service where standing up Postgres to try one agent is not worth it.
 * Every method keeps the same narrow guarantee the Postgres one does, which
 * is what makes a harness test against this a test of the harness rather than
 * of the double — the lease/finish/open semantics are the same, only the
 * durability is missing.
 *
 * Single-threaded JavaScript is the lock: each method runs to its first
 * `await` atomically, and none of them await.
 */
export class MemoryHarnessStore implements HarnessStore {
  readonly runs = new Map<string, Run>();
  readonly frames = new Map<string, Frame>();
  readonly interrupts = new Map<string, Interrupt>();
  readonly groups = new Map<string, RunGroup>();
  /** Last frame seq handed out per run, as `run.frame_seq` is in Postgres. */
  private readonly frameSeqs = new Map<string, number>();
  readonly events: { frameId: string; type: string; payload?: unknown }[] = [];
  /** `run_idempotency`: tenant and key to the run it started. */
  private readonly keys = new Map<string, string>();

  constructor(private readonly clock: Clock) {}

  private now(): Date {
    return this.clock.now();
  }

  async findRunByIdempotencyKey(tenantId: string, key: string): Promise<Run | null> {
    const runId = this.keys.get(`${tenantId}\u0000${key}`);
    return runId ? this.getRun(runId) : null;
  }

  async createRuns(inputs: readonly NewRun[]): Promise<{ run: Run; created: boolean }[]> {
    const results: { run: Run; created: boolean }[] = [];
    for (const input of inputs) results.push(await this.createRun(input));
    return results;
  }

  async createRun(input: NewRun): Promise<{ run: Run; created: boolean }> {
    const byId = this.runs.get(input.id);
    if (byId) return { run: { ...byId }, created: false };
    if (input.idempotencyKey) {
      const existing = await this.findRunByIdempotencyKey(input.tenantId, input.idempotencyKey);
      if (existing) return { run: existing, created: false };
    }
    const now = this.now();
    const run: Run = {
      id: input.id,
      tenantId: input.tenantId,
      processKind: input.processKind,
      processName: input.processName,
      status: 'queued',
      groupKey: input.groupKey ?? null,
      idempotencyKey: input.idempotencyKey ?? null,
      idempotencyHash: input.idempotencyHash ?? null,
      parentRunId: input.parentRunId ?? null,
      parentInterruptId: input.parentInterruptId ?? null,
      rootRunId: input.rootRunId ?? input.id,
      depth: input.depth ?? 0,
      trigger: input.trigger ?? 'api',
      priority: input.priority ?? 0,
      definition: input.definition,
      input: input.input,
      output: null,
      error: null,
      conversationId: input.conversationId ?? null,
      turnsCompleted: 0,
      cancelRequestedAt: null,
      cancelReason: null,
      leasedBy: null,
      leaseUntil: null,
      wakeRequested: false,
      nextWakeAt: now,
      metadata: input.metadata ?? {},
      toolQueue: input.toolQueue ?? null,
      // The memory queue keeps first grants itself.
      firstGrantedAt: null,
      approvals: input.rootRunId && input.rootRunId !== input.id ? (this.runs.get(input.rootRunId)?.approvals ?? null) : (input.approvals ?? null),
      inboxSeq: input.inboxSeq ?? 0,
      queuedSeq: 0,
      followUpRunId: null,
      createdAt: now,
      updatedAt: now,
      startedAt: null,
      endedAt: null,
    };
    this.runs.set(run.id, run);
    if (run.idempotencyKey) this.keys.set(`${run.tenantId}\u0000${run.idempotencyKey}`, run.id);
    if (run.groupKey) await this.touchGroup(run.tenantId, run.groupKey);
    return { run, created: true };
  }

  async getRun(runId: string): Promise<Run | null> {
    return this.runs.get(runId) ?? null;
  }

  async loadRunState(runId: string) {
    const run = this.runs.get(runId);
    if (!run) return null;
    const frames = [...this.frames.values()]
      .filter((frame) => frame.runId === runId)
      .sort((a, b) => a.seq - b.seq);
    const interrupts = [...this.interrupts.values()]
      .filter((interrupt) => interrupt.runId === runId)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    return { run: { ...run }, frames: frames.map((f) => ({ ...f })), interrupts: interrupts.map((i) => ({ ...i })) };
  }

  async loadRunForPlanning(runId: string) {
    const state = await this.loadRunState(runId);
    if (!state) return null;
    // Stripped here too, so an orchestrator that came to read them fails in memory as it would on Postgres.
    const frames = state.frames.map(({ input: _input, checkpoint: _checkpoint, ...planned }): PlannedFrame => planned);
    // Pauses live in Postgres or Redis, never here.
    return { ...state, frames, paused: false };
  }

  async interruptsHolding(runId: string, reservationId: string): Promise<Interrupt[]> {
    const holds = (interrupt: Interrupt) =>
      interrupt.reservationId === reservationId || interrupt.settledHolds.some((hold) => hold.reservationId === reservationId);
    return [...this.interrupts.values()]
      .filter((interrupt) => interrupt.runId === runId && holds(interrupt))
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .map((interrupt) => ({ ...interrupt }));
  }

  async acquireRunLease(runId: string, podId: string, leaseUntil: Date): Promise<Run | null> {
    const run = this.runs.get(runId);
    if (!run || isTerminalRun(run.status)) return null;
    const now = this.now().getTime();
    if (run.leasedBy && run.leasedBy !== podId && run.leaseUntil && run.leaseUntil.getTime() > now) {
      return null;
    }
    run.leasedBy = podId;
    run.leaseUntil = leaseUntil;
    run.wakeRequested = false;
    run.nextWakeAt = null;
    if (run.status === 'queued' || run.status === 'waiting') run.status = 'running';
    if (!run.startedAt) run.startedAt = this.now();
    run.updatedAt = this.now();
    return { ...run };
  }

  async renewRunLease(runId: string, podId: string, leaseUntil: Date): Promise<boolean> {
    const run = this.runs.get(runId);
    if (!run || run.leasedBy !== podId) return false;
    run.leaseUntil = leaseUntil;
    return true;
  }

  async releaseRunLease(runId: string, podId: string, patch: RunPatch): Promise<{ due: boolean }> {
    const run = this.runs.get(runId);
    if (!run || run.leasedBy !== podId) return { due: false };
    // As Postgres: a stamp made during the advance stands against the time it
    // parked with, and a wake asked for meanwhile makes it due now.
    const stamped = run.wakeRequested ? this.now() : run.nextWakeAt;
    const parked = patch.nextWakeAt ?? null;
    const nextWakeAt = stamped && parked ? (stamped < parked ? stamped : parked) : (stamped ?? parked);
    Object.assign(run, patch, { nextWakeAt, leasedBy: null, leaseUntil: null, wakeRequested: false, updatedAt: this.now() });
    return { due: !isTerminalRun(run.status) && run.nextWakeAt !== null && run.nextWakeAt <= this.now() };
  }

  async requestWake(runId: string): Promise<{ held: boolean }> {
    const run = this.runs.get(runId);
    if (!run) return { held: true };
    run.wakeRequested = true;
    return { held: run.leasedBy !== null && run.leaseUntil !== null && run.leaseUntil > this.now() };
  }

  async updateRun(runId: string, patch: RunPatch): Promise<Run | null> {
    const run = this.runs.get(runId);
    if (!run) return null;
    Object.assign(run, patch, { updatedAt: this.now() });
    return { ...run };
  }

  async noteSent(runId: string, sent: { inboxSeq?: number; queuedSeq?: number; followUpRunId?: string }): Promise<Run | null> {
    const run = this.runs.get(runId);
    if (!run || isTerminalRun(run.status)) return null;
    if (sent.inboxSeq !== undefined) run.inboxSeq = Math.max(run.inboxSeq, sent.inboxSeq);
    if (sent.queuedSeq !== undefined) run.queuedSeq = Math.max(run.queuedSeq, sent.queuedSeq);
    if (sent.followUpRunId !== undefined) run.followUpRunId ??= sent.followUpRunId;
    run.updatedAt = this.now();
    return { ...run };
  }

  async setTreeApprovals(rootRunId: string, scope: 'run' | 'conversation', override: ApprovalOverride | null): Promise<{ approvals: RunApprovals | null; runIds: string[] }> {
    const written: string[] = [];
    for (const run of this.runs.values()) {
      if (run.rootRunId !== rootRunId || (run.id !== rootRunId && isTerminalRun(run.status))) continue;
      const next: RunApprovals = { ...run.approvals };
      if (override) next[scope] = override;
      else delete next[scope];
      run.approvals = Object.keys(next).length > 0 ? next : null;
      written.push(run.id);
    }
    return { approvals: this.runs.get(rootRunId)?.approvals ?? null, runIds: written };
  }

  async listChildRuns(runId: string): Promise<Run[]> {
    return [...this.runs.values()].filter((run) => run.parentRunId === runId);
  }

  async listRunsByKey(tenantId: string, groupKey: string): Promise<Run[]> {
    return [...this.runs.values()].filter((run) => run.tenantId === tenantId && run.groupKey === groupKey);
  }

  async listRunsForConversation(conversationId: string): Promise<Run[]> {
    return [...this.runs.values()]
      .filter((run) => run.conversationId === conversationId)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  }

  async listRuns(tenantId: string, filter: RunFilter & { limit: number }): Promise<Run[]> {
    return [...this.runs.values()]
      .filter(
        (run) =>
          run.tenantId === tenantId &&
          (!filter.status || filter.status.includes(run.status)) &&
          (!filter.processName || run.processName === filter.processName) &&
          (!filter.processKind || run.processKind === filter.processKind),
      )
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, filter.limit);
  }

  async openFrame(input: OpenFrame): Promise<{ frame: Frame; reused: boolean }> {
    const existing = [...this.frames.values()].find(
      (frame) => frame.runId === input.runId && frame.key === input.key,
    );
    const now = this.now();
    if (existing) {
      if (existing.status === 'retry_wait' || (existing.status === 'running' && (existing.leaseUntil?.getTime() ?? 0) < now.getTime())) {
        existing.status = 'running';
        existing.attempt += 1;
        existing.leaseUntil = new Date(now.getTime() + input.leaseMs);
        existing.nextAttemptAt = null;
        existing.leasedBy = input.leasedBy ?? null;
        // The previous attempt's error stays: model failover reads it.
        this.events.push({ frameId: existing.id, type: 'start', payload: { attempt: existing.attempt } });
        return { frame: { ...existing }, reused: false };
      }
      if (existing.status === 'resource_wait') {
        existing.status = 'running';
        existing.leaseUntil = new Date(now.getTime() + input.leaseMs);
        existing.leasedBy = input.leasedBy ?? null;
        this.events.push({ frameId: existing.id, type: 'resume', payload: { attempt: existing.attempt } });
        return { frame: { ...existing }, reused: false };
      }
      return { frame: { ...existing }, reused: true };
    }
    const seq = (this.frameSeqs.get(input.runId) ?? 0) + 1;
    this.frameSeqs.set(input.runId, seq);
    const frame: Frame = {
      id: FrameId.forRun(input.runId).value,
      runId: input.runId,
      tenantId: input.tenantId,
      seq,
      key: input.key,
      kind: input.kind,
      status: 'running',
      attempt: 1,
      input: input.input,
      output: null,
      error: null,
      checkpoint: null,
      nextAttemptAt: null,
      leaseUntil: new Date(now.getTime() + input.leaseMs),
      leasedBy: input.leasedBy ?? null,
      startedAt: now,
      endedAt: null,
    };
    this.frames.set(frame.id, frame);
    this.events.push({ frameId: frame.id, type: 'start', payload: { attempt: 1 } });
    return { frame: { ...frame }, reused: false };
  }

  async finishFrame(frameId: string, patch: FinishFrame, fence?: FrameFence): Promise<Frame | null> {
    const frame = this.frames.get(frameId);
    if (!frame || !holds(frame, fence)) return null;
    frame.status = patch.status;
    if (patch.output !== undefined) frame.output = patch.output;
    if (patch.error !== undefined) frame.error = patch.error;
    frame.nextAttemptAt = patch.nextAttemptAt ?? null;
    if (patch.checkpoint !== undefined) frame.checkpoint = patch.checkpoint;
    frame.leaseUntil = null;
    frame.leasedBy = null;
    if (isTerminalFrame(patch.status)) frame.endedAt = this.now();
    this.events.push({ frameId, type: patch.status, payload: patch.error ?? undefined });
    return { ...frame };
  }

  async setFrameCheckpoint(frameId: string, checkpoint: Record<string, unknown>, fence?: FrameFence): Promise<boolean> {
    const frame = this.frames.get(frameId);
    if (!frame || !holds(frame, fence)) return false;
    frame.checkpoint = { ...(frame.checkpoint ?? {}), ...checkpoint };
    return true;
  }

  async renewFrameLease(frameId: string, leaseUntil: Date, fence?: FrameFence): Promise<boolean> {
    const frame = this.frames.get(frameId);
    if (frame?.status !== 'running' || !holds(frame, fence)) return false;
    frame.leaseUntil = leaseUntil;
    return true;
  }

  async recordFrameEvent(frameId: string, type: string, payload?: unknown): Promise<void> {
    this.events.push({ frameId, type, payload });
  }

  async listFrames(runId: string): Promise<Frame[]> {
    return [...this.frames.values()].filter((f) => f.runId === runId).sort((a, b) => a.seq - b.seq);
  }

  async getFrame(frameId: string): Promise<Frame | null> {
    return this.frames.get(frameId) ?? null;
  }

  /** Offers nothing itself: the tool dispatch store is separate here. */
  async openInterruptsOffering(inputs: NewInterrupt[]): Promise<{ interrupts: Interrupt[]; offered: OfferedCall[] }> {
    // As Postgres: a tool call the root's overrides now say asks first goes
    // behind an approval as it is written, letting go of its share.
    const checked = inputs.map((input) => {
      if (input.kind !== 'tool_call' || input.payload.awaitingApproval === true) return input;
      const approvals = this.runs.get(input.rootRunId)?.approvals;
      if (overridesSay(approvals, String(input.payload.toolName)) !== 'require') return input;
      const { hold, ...rest } = input;
      return { ...rest, payload: { ...input.payload, awaitingApproval: true }, ...(hold ? { claims: hold.heldClaims } : {}) };
    });
    return { interrupts: await this.openInterrupts(checked), offered: [] };
  }

  async openInterrupts(inputs: NewInterrupt[]): Promise<Interrupt[]> {
    const out: Interrupt[] = [];
    for (const input of inputs) {
      const existing = [...this.interrupts.values()].find(
        (interrupt) => interrupt.runId === input.runId && interrupt.key === input.key,
      );
      if (existing) {
        out.push({ ...existing });
        continue;
      }
      const interrupt: Interrupt = {
        id: input.id || InterruptId.forRun(input.runId).value,
        runId: input.runId,
        rootRunId: input.rootRunId,
        tenantId: input.tenantId,
        frameId: input.frameId,
        kind: input.kind,
        status: 'open',
        key: input.key,
        payload: input.payload,
        reservationId: input.hold?.reservationId ?? null,
        heldClaims: input.hold?.heldClaims ?? input.claims ?? [],
        soleHolder: input.hold?.soleHolder === true,
        settledHolds: [],
        resolution: null,
        resolvedBy: null,
        resolvedHandout: null,
        dueAt: input.dueAt ?? null,
        createdAt: this.now(),
        resolvedAt: null,
      };
      this.interrupts.set(interrupt.id, interrupt);
      out.push({ ...interrupt });
    }
    return out;
  }

  async getInterrupt(id: string): Promise<Interrupt | null> {
    return this.interrupts.get(id) ?? null;
  }

  async findInterrupt(runId: string, key: string): Promise<Interrupt | null> {
    return [...this.interrupts.values()].find((i) => i.runId === runId && i.key === key) ?? null;
  }

  async resolveInterrupt(
    id: string,
    resolution: Record<string, unknown>,
    resolvedBy: string | null,
    status: 'resolved' | 'cancelled' | 'expired' = 'resolved',
  ): Promise<Interrupt | null> {
    const { interrupts } = await this.resolveInterrupts({ resolutions: [{ id, resolution }], resolvedBy, status });
    return interrupts[0] ?? null;
  }

  async resolveInterrupts(input: ResolveInput): Promise<{ interrupts: Interrupt[]; wake: string[] }> {
    const interrupts: Interrupt[] = [];
    const wake = new Set<string>();
    for (const { id, resolution, handout } of input.resolutions) {
      const interrupt = this.interrupts.get(id);
      if (!interrupt || interrupt.status !== 'open') continue;
      if (input.plainToolCallOf !== undefined) {
        const payload = interrupt.payload;
        const plain =
          interrupt.tenantId === input.plainToolCallOf &&
          interrupt.kind === 'tool_call' &&
          payload.awaitingApproval !== true &&
          payload.awaitingRetry !== true &&
          'conversationId' in payload &&
          payload.conversationId === null;
        if (!plain) continue;
      }
      interrupt.status = input.status ?? 'resolved';
      interrupt.resolution = resolution;
      interrupt.resolvedBy = input.resolvedBy;
      interrupt.resolvedHandout = handout ?? null;
      interrupt.resolvedAt = this.now();
      // As Postgres: the run is due, so a lost wake is still found; a resolution
      // that made an idle run due wakes it, and one held by an advance is
      // woken by that advance letting go of it due.
      const run = this.runs.get(interrupt.runId);
      const held = run?.leasedBy && run.leaseUntil && run.leaseUntil > this.now();
      const dueAndFree = run?.nextWakeAt && run.nextWakeAt <= this.now() && !held;
      if (run && !dueAndFree) {
        run.nextWakeAt = this.now();
        if (!held) wake.add(run.id);
      }
      interrupts.push({ ...interrupt });
    }
    return { interrupts, wake: [...wake] };
  }

  async patchInterruptPayload(id: string, patch: Record<string, unknown>, hold: HoldPatch = {}): Promise<Interrupt | null> {
    const interrupt = this.interrupts.get(id);
    if (!interrupt || interrupt.status !== 'open') return null;
    interrupt.payload = { ...interrupt.payload, ...patch };
    if (hold.reservationId !== undefined) interrupt.reservationId = hold.reservationId;
    if (hold.settledHolds !== undefined) interrupt.settledHolds = hold.settledHolds;
    return { ...interrupt };
  }

  async cancelOpenInterrupts(runId: string, reason: string): Promise<Interrupt[]> {
    const cancelled: Interrupt[] = [];
    for (const interrupt of this.interrupts.values()) {
      if (interrupt.runId === runId && interrupt.status === 'open') {
        interrupt.status = 'cancelled';
        interrupt.resolution = { reason };
        interrupt.resolvedAt = this.now();
        cancelled.push({ ...interrupt });
      }
    }
    return cancelled;
  }

  async listOpenInterruptsUnderRoot(rootRunId: string): Promise<Interrupt[]> {
    return [...this.interrupts.values()].filter((i) => i.rootRunId === rootRunId && i.status === 'open');
  }

  async heldReservations(reservationIds: readonly string[]): Promise<Set<string>> {
    const wanted = new Set(reservationIds);
    const held = new Set<string>();
    for (const interrupt of this.interrupts.values()) {
      const id = interrupt.reservationId;
      if (interrupt.status === 'open' && id !== null && wanted.has(id)) held.add(id);
    }
    for (const frame of this.frames.values()) {
      const id = (frame.output as { id?: unknown } | null)?.id;
      const run = this.runs.get(frame.runId);
      if (frame.key === FrameKeys.admit() && typeof id === 'string' && wanted.has(id) && run && !isTerminalRun(run.status)) held.add(id);
    }
    return held;
  }

  async listOpenInterrupts(filter: {
    tenantId: string;
    kind?: Interrupt['kind'];
    payloadEquals?: PayloadEquals;
    rootRunId?: string;
    groupKey?: string;
  }): Promise<Interrupt[]> {
    return [...this.interrupts.values()].filter((interrupt) => {
      if (interrupt.tenantId !== filter.tenantId || interrupt.status !== 'open') return false;
      if (filter.kind && interrupt.kind !== filter.kind) return false;
      if (filter.rootRunId && interrupt.rootRunId !== filter.rootRunId) return false;
      if (filter.groupKey !== undefined && this.runs.get(interrupt.runId)?.groupKey !== filter.groupKey) return false;
      if (filter.payloadEquals && interrupt.payload[filter.payloadEquals.key] !== filter.payloadEquals.value) return false;
      return true;
    });
  }

  private groupMapKey(tenantId: string, groupKey: string): string {
    return `${tenantId}\u0000${groupKey}`;
  }

  async touchGroup(tenantId: string, groupKey: string): Promise<void> {
    const key = this.groupMapKey(tenantId, groupKey);
    const existing = this.groups.get(key);
    if (existing) {
      existing.touchedAt = this.now();
      return;
    }
    this.groups.set(key, {
      tenantId,
      groupKey,
      status: 'open',
      touchedAt: this.now(),
      closedAt: null,
      settledAt: null,
    });
  }

  async closeGroup(tenantId: string, groupKey: string): Promise<boolean> {
    const group = this.groups.get(this.groupMapKey(tenantId, groupKey));
    if (!group || group.status === 'closed') return false;
    group.status = 'closed';
    group.closedAt = this.now();
    return true;
  }

  async getGroup(tenantId: string, groupKey: string): Promise<RunGroup | null> {
    return this.groups.get(this.groupMapKey(tenantId, groupKey)) ?? null;
  }

  async countGroupRuns(tenantId: string, groupKey: string): Promise<Partial<Record<RunStatus, number>>> {
    const counts: Partial<Record<RunStatus, number>> = {};
    for (const run of this.runs.values()) {
      if (run.tenantId !== tenantId || run.groupKey !== groupKey || run.parentRunId) continue;
      counts[run.status] = (counts[run.status] ?? 0) + 1;
    }
    return counts;
  }

  async groupHasActiveRoots(tenantId: string, groupKey: string): Promise<boolean> {
    for (const run of this.runs.values()) {
      if (run.tenantId === tenantId && run.groupKey === groupKey && !run.parentRunId && !isTerminalRun(run.status)) return true;
    }
    return false;
  }

  async markGroupSettled(tenantId: string, groupKey: string): Promise<boolean> {
    const group = this.groups.get(this.groupMapKey(tenantId, groupKey));
    if (!group || group.settledAt) return false;
    group.settledAt = this.now();
    return true;
  }

  async requestCancelIn(tenantId: string, groupKey: string | null, reason: string): Promise<Run[]> {
    return this.inTarget(tenantId, groupKey).map((run) => {
      run.cancelRequestedAt ??= this.now();
      run.cancelReason ??= reason;
      Object.assign(run, { nextWakeAt: this.now(), updatedAt: this.now() });
      return { ...run };
    });
  }

  async markDueIn(tenantId: string, groupKey: string | null): Promise<string[]> {
    return this.inTarget(tenantId, groupKey).map((run) => {
      Object.assign(run, { nextWakeAt: this.now(), updatedAt: this.now() });
      return run.id;
    });
  }

  private inTarget(tenantId: string, groupKey: string | null): Run[] {
    return [...this.runs.values()].filter((run) => run.tenantId === tenantId && (groupKey === null || run.groupKey === groupKey) && !isTerminalRun(run.status));
  }

  async expiredRunningFrames(now: Date, limit: number): Promise<Frame[]> {
    return [...this.frames.values()]
      .filter((f) => f.status === 'running' && f.leaseUntil !== null && f.leaseUntil.getTime() < now.getTime())
      .slice(0, limit)
      .map((f) => ({ ...f }));
  }

  async framesRunningOn(podId: string, limit: number): Promise<Frame[]> {
    return [...this.frames.values()]
      .filter((f) => f.status === 'running' && f.leasedBy === podId)
      .slice(0, limit)
      .map((f) => ({ ...f }));
  }

  private sweep: { leasedBy: string; until: number } | null = null;

  async acquireSweepLease(podId: string, leaseMs: number): Promise<boolean> {
    const now = this.now().getTime();
    if (this.sweep && this.sweep.leasedBy !== podId && this.sweep.until > now) return false;
    this.sweep = { leasedBy: podId, until: now + leaseMs };
    return true;
  }

  async releaseRunsHeldBy(podId: string): Promise<string[]> {
    const held = [...this.runs.values()].filter((run) => run.leasedBy === podId);
    for (const run of held) Object.assign(run, { leasedBy: null, leaseUntil: null, nextWakeAt: this.now(), updatedAt: this.now() });
    return held.map((run) => run.id);
  }

  async dueInterrupts(now: Date, limit: number): Promise<Interrupt[]> {
    return [...this.interrupts.values()]
      .filter((i) => i.status === 'open' && i.dueAt !== null && i.dueAt.getTime() <= now.getTime())
      .slice(0, limit);
  }

  async runsNeedingWake(now: Date, limit: number): Promise<Run[]> {
    const out: Run[] = [];
    for (const run of this.runs.values()) {
      if (isTerminalRun(run.status)) continue;
      const leaseLive = run.leaseUntil !== null && run.leaseUntil.getTime() > now.getTime();
      const due = !leaseLive && run.nextWakeAt !== null && run.nextWakeAt.getTime() <= now.getTime();
      const abandoned = run.leasedBy !== null && run.leaseUntil !== null && !leaseLive;
      if (due || abandoned) out.push({ ...run });
      if (out.length >= limit) break;
    }
    return out;
  }

  async staleOpenGroups(before: Date, limit: number): Promise<RunGroup[]> {
    return [...this.groups.values()]
      .filter((g) => g.status === 'open' && g.touchedAt.getTime() < before.getTime())
      .slice(0, limit);
  }
}

/** The same condition as the Postgres store's `fenced`. */
function holds(frame: Frame, fence: FrameFence | undefined): boolean {
  return !fence || (frame.status === 'running' && frame.attempt === fence.attempt && frame.leasedBy === fence.leasedBy);
}

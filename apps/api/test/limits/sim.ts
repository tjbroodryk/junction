import { MemoryEventBus } from '../../src/event-bus/infrastructure/memory/memory-event-bus.js';
import { InterruptService, NoopToolCallLedger } from '../../src/harness/application/interrupt.service.js';
import { NoopRunPauseStore, type ContinuationScheduler, type WakeOptions } from '../../src/harness/application/ports.js';
import { ResourceAdmission } from '../../src/harness/application/resource-admission.js';
import { ResourceDrain } from '../../src/harness/application/resource-drain.js';
import { ResourceLedger } from '../../src/harness/application/resource-ledger.js';
import { RunService } from '../../src/harness/application/run.service.js';
import type { DrainOrder } from '../../src/harness/domain/fair-queue.js';
import type { ResourceClaim } from '../../src/harness/domain/resources.js';
import type { Run } from '../../src/harness/domain/run.js';
import { MemoryHarnessStore } from '../../src/harness/infrastructure/memory/memory-harness-store.js';
import { MemoryResourceQueueStore } from '../../src/harness/infrastructure/memory/memory-resource-queue-store.js';
import { MemoryTranscriptStore } from '../../src/harness/infrastructure/memory/memory-transcript-store.js';
import { MemoryResourceGate } from '../../src/harness/infrastructure/memory/memory-resource-gate.js';
import type { PolicySpec } from '../../src/limits/domain/policy.js';
import { FakeClock } from '../../src/kernel/fake-clock.js';
import { MemoryUnitOfWork } from '../../src/database/memory-unit-of-work.js';
import { CompactionService } from '../../src/harness/application/compaction.js';
import { PullToolSignal } from '../../src/harness/application/pull-tool-signal.js';
import { ToolHandOuts } from '../../src/harness/application/tool-hand-outs.js';
import { MemoryCompactionPolicyStore } from '../../src/harness/infrastructure/memory/memory-compaction-policy-store.js';
import { MemoryToolHandOutStore } from '../../src/harness/infrastructure/memory/memory-tool-hand-out-store.js';
import { seededCatalog } from '../../src/harness/testing/memory-world.js';
import { PluginRegistry } from '../../src/plugins/application/plugin-registry.js';

/**
 * Layer 1 of `docs/metering-tests.md`: the real admission, drain, fair queue
 * and memory store, a limiter with the SQL's arithmetic, and a workload in
 * virtual time. What stands in for the harness is only the loop that runs a
 * root's steps one after another; everything that decides who gets capacity
 * is production code.
 *
 * Every run comes off one seed, so a failure replays exactly.
 */
export interface SimOptions {
  seed?: number;
  keys: Record<string, Omit<PolicySpec, 'pattern'>>;
  order?: DrainOrder;
}

export interface BackfillOptions {
  roots: number;
  stepsPerRoot: number;
  latencyMs: number;
  startAtMs?: number;
  /** The step's estimate on the shared key, in the key's unit. */
  cost?: number;
}

export interface InteractiveOptions {
  ratePerSec: number;
  latencyMs: number;
  cost?: number;
  startAtMs?: number;
  untilMs?: number;
}

export interface Grant {
  at: number;
  tenant: string;
  rootId: string;
  key: string;
  cost: number;
  requestedAt: number;
  interactive: boolean;
}

interface SimRoot {
  run: Run;
  tenant: string;
  steps: number;
  done: number;
  latencyMs: number;
  claims: ResourceClaim[];
  finishedAt: number | null;
  cancelled: boolean;
}

interface Event {
  at: number;
  seq: number;
  dedupe: string | null;
  fire: () => Promise<unknown>;
}

const TICK_SWEEP_MS = 60_000;

export function limitsSim(options: SimOptions) {
  return new Sim(options);
}

export class Sim {
  readonly clock = new FakeClock();
  readonly store = new MemoryHarnessStore(this.clock);
  readonly queue = new MemoryResourceQueueStore(this.store);
  readonly gate: MemoryResourceGate;
  readonly admission: ResourceAdmission;
  readonly drains: ResourceDrain;
  readonly log: GrantLog;

  private readonly events: Event[] = [];
  private readonly pendingDedupe = new Set<string>();
  private seq = 0;
  private readonly random: () => number;
  private readonly roots = new Map<string, SimRoot>();
  private readonly requested = new Map<string, number>();
  private readonly tenants = new Map<string, { ownKey: string | null }>();
  private readonly start: number;

  constructor(private readonly options: SimOptions) {
    this.start = this.clock.now().getTime();
    this.random = mulberry32(options.seed ?? 1);
    // A horizon of 0 unless a scenario says otherwise: nothing is booked
    // ahead, so everything that cannot run now queues, which is the order
    // these scenarios measure.
    this.gate = new MemoryResourceGate(this.clock, Object.fromEntries(Object.entries(options.keys).map(([key, policy]) => [key, withHorizon(policy)])));
    const scheduler = this.scheduler();
    const bus = new MemoryEventBus();
    const transcript = new MemoryTranscriptStore();
    const pauses = new NoopRunPauseStore();
    const compaction = new CompactionService(new MemoryCompactionPolicyStore(), seededCatalog());
    const runs = new RunService(this.store, scheduler, transcript, bus, this.clock, pauses, compaction, new PluginRegistry());
    const resources = new ResourceLedger(this.store, this.gate, this.queue, scheduler);
    const handOuts = new ToolHandOuts(new MemoryToolHandOutStore(this.store), new PullToolSignal(bus), { leaseMs: 5 * 60_000 }, this.clock, pauses, new MemoryUnitOfWork(), this.gate);
    const interrupts = new InterruptService(this.store, scheduler, transcript, new NoopToolCallLedger(), runs, bus, this.clock, resources, handOuts);
    this.admission = new ResourceAdmission(this.store, this.queue, this.gate, interrupts, scheduler, this.clock, resources, 0);
    this.drains = new ResourceDrain(this.store, this.queue, this.gate, interrupts, scheduler, this.clock, bus.podId, options.order ?? 'fair');
    this.log = new GrantLog(this.start, options.keys);
  }

  /** The shared key every step claims; the first one in `keys`. */
  get key(): string {
    return Object.keys(this.options.keys)[0]!;
  }

  tenant(name: string, settings: { weight?: number; ownKey?: Omit<PolicySpec, 'pattern'> } = {}) {
    const ownKey = settings.ownKey ? `${name}::own-limit` : null;
    if (settings.ownKey && ownKey) this.gate.policies[ownKey] = withHorizon(settings.ownKey);
    if (settings.weight) {
      this.queue.setWeight(this.key, name, settings.weight);
      this.log.weights.set(name, settings.weight);
    }
    this.tenants.set(name, { ownKey });
    return {
      backfill: (spec: BackfillOptions) => {
        this.at(spec.startAtMs ?? 0, async () => {
          for (let i = 0; i < spec.roots; i += 1) await this.startRoot(name, spec.stepsPerRoot, spec.latencyMs, spec.cost ?? 1, false);
        });
      },
      interactive: (spec: InteractiveOptions) => {
        let at = spec.startAtMs ?? 0;
        const until = spec.untilMs ?? Infinity;
        const mean = 1_000 / spec.ratePerSec;
        while (at < until && at < 24 * 3_600_000) {
          this.at(at, () => this.startRoot(name, 1, spec.latencyMs, spec.cost ?? 1, true));
          at += -Math.log(1 - this.random()) * mean;
          if (!Number.isFinite(until) && at > 3_600_000) break;
        }
      },
      /** One root now, for the hand-checked orders. */
      root: async (steps: number, latencyMs = 0, cost = 1) => this.startRoot(name, steps, latencyMs, cost, false),
    };
  }

  /** Cancels a root mid-flight, as finalising it would: give back a grant it never used, close its waits. */
  async cancel(rootId: string): Promise<void> {
    const root = this.roots.get(rootId);
    if (!root || root.finishedAt !== null) return;
    root.cancelled = true;
    const frames = await this.store.listFrames(rootId);
    await this.store.updateRun(rootId, { cancelRequestedAt: this.clock.now() } as never);
    await this.admission.cancelled(root.run, frames);
    await this.store.cancelOpenInterrupts(rootId, 'cancelled');
    for (const frame of frames) {
      if (frame.status === 'resource_wait') await this.store.finishFrame(frame.id, { status: 'cancelled' });
    }
    this.log.cancelled(root.tenant, this.clock.now().getTime(), this.waitingSteps(rootId));
  }

  /** Schedules `fire` at `ms` after the simulation's start. */
  at(ms: number, fire: () => Promise<unknown>): void {
    this.push(this.start + ms, fire, null);
  }

  async run(options: { forMs: number }): Promise<GrantLog> {
    const end = this.start + options.forMs;
    for (let sweep = this.start + TICK_SWEEP_MS; sweep <= end; sweep += TICK_SWEEP_MS) {
      this.push(sweep, () => this.sweep(), null);
    }
    while (this.events.length > 0 && this.events[0]!.at <= end) {
      const event = this.events.shift()!;
      if (event.dedupe) this.pendingDedupe.delete(event.dedupe);
      if (event.at > this.clock.now().getTime()) this.clock.set(new Date(event.at));
      await event.fire();
    }
    this.clock.set(new Date(end));
    this.log.end = end;
    this.log.parkedAtEnd = await this.parked();
    this.log.openReservations = this.gate.openReservations();
    this.log.rootsTotal = this.roots.size;
    return this.log;
  }

  async parked(): Promise<number> {
    return [...this.store.interrupts.values()].filter((interrupt) => interrupt.kind === 'resource' && interrupt.status === 'open').length;
  }

  rootsOf(tenant: string): string[] {
    return [...this.roots.values()].filter((root) => root.tenant === tenant).map((root) => root.run.id);
  }

  private async startRoot(tenant: string, steps: number, latencyMs: number, cost: number, interactive: boolean): Promise<void> {
    const id = `run_${tenant}${String(this.roots.size).padStart(5, '0')}`;
    const { run } = await this.store.createRun({
      id,
      tenantId: tenant,
      processKind: 'agent',
      processName: 'agent',
      definition: { kind: 'agent', name: 'agent', model: 'sim' } as never,
      input: null,
      // Someone watching: chat's default.
      priority: interactive ? 9 : 0,
    });
    const claims: ResourceClaim[] = [{ key: this.key, meter: 'units', estimate: cost }];
    const ownKey = this.tenants.get(tenant)?.ownKey;
    if (ownKey) claims.push({ key: ownKey, meter: 'units', estimate: cost });
    const root: SimRoot = { run, tenant, steps, done: 0, latencyMs, claims, finishedAt: null, cancelled: false };
    this.roots.set(id, root);
    this.log.rootStarted(tenant, id, this.clock.now().getTime());
    await this.step(root);
  }

  private async step(root: SimRoot): Promise<void> {
    if (root.cancelled || root.finishedAt !== null) return;
    const { frame, reused } = await this.store.openFrame({
      runId: root.run.id,
      tenantId: root.tenant,
      key: `step:${root.done}`,
      kind: 'agent.llm',
      input: null,
      leaseMs: 24 * 3_600_000,
    });
    // Already granted and running: a second wake for the same step.
    if (reused) return;
    const now = this.clock.now().getTime();
    if (!this.requested.has(frame.id)) {
      this.requested.set(frame.id, now);
      this.log.requested(root.tenant, now);
    }

    const admission = await this.admission.admit(root.run, frame, root.claims);
    if (admission.outcome === 'parked') {
      // As an advance letting go of a parked run: not due, so the drain's
      // answer is what wakes it.
      await this.store.updateRun(root.run.id, { nextWakeAt: null });
      return;
    }
    if (admission.outcome === 'impossible') throw new Error(`impossible in a simulation: ${admission.message}`);

    this.log.granted({
      at: now,
      tenant: root.tenant,
      rootId: root.run.id,
      key: this.key,
      cost: root.claims[0]!.estimate,
      requestedAt: this.requested.get(frame.id)!,
      interactive: root.run.priority > 0,
    });
    this.push(now + root.latencyMs, async () => {
      if (root.cancelled) {
        await this.admission.refund(admission.reservationId, root.claims);
        return;
      }
      await this.store.finishFrame(frame.id, { status: 'completed', output: null });
      await this.admission.settle(admission.reservationId, root.claims, { units: root.claims[0]!.estimate });
      root.done += 1;
      if (root.done === root.steps) {
        root.finishedAt = this.clock.now().getTime();
        await this.store.updateRun(root.run.id, { status: 'completed', endedAt: this.clock.now() });
        this.log.rootFinished(root.tenant, root.run.id, root.finishedAt);
        return;
      }
      await this.step(root);
    }, null);
  }

  private async resume(runId: string): Promise<void> {
    const root = this.roots.get(runId);
    if (root) await this.step(root);
  }

  private async sweep(): Promise<void> {
    for (const key of await this.queue.dueDrains(this.clock.now(), 200)) await this.drains.drain(key);
  }

  private waitingSteps(rootId: string): number {
    return [...this.store.interrupts.values()].filter(
      (interrupt) => interrupt.runId === rootId && interrupt.kind === 'resource' && interrupt.status === 'cancelled',
    ).length;
  }

  private scheduler(): ContinuationScheduler {
    return {
      wake: async (runId: string, options: WakeOptions = {}) => {
        this.push(this.clock.now().getTime() + (options.delayMs ?? 0), () => this.resume(runId), options.dedupeKey ?? null);
      },
      drain: async (resourceKey: string, options: WakeOptions = {}) => {
        const at = this.clock.now().getTime() + (options.delayMs ?? 0);
        // Immediate drains of one key in one instant collapse, as one tick of the local scheduler does.
        this.push(at, () => this.drains.drain(resourceKey), options.dedupeKey ?? `drain:${resourceKey}@${at}`);
      },
    };
  }

  private push(at: number, fire: () => Promise<unknown>, dedupe: string | null): void {
    if (dedupe) {
      if (this.pendingDedupe.has(dedupe)) return;
      this.pendingDedupe.add(dedupe);
    }
    this.seq += 1;
    const event: Event = { at, seq: this.seq, dedupe, fire };
    let lo = 0;
    let hi = this.events.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const other = this.events[mid]!;
      if (other.at < at || (other.at === at && other.seq < event.seq)) lo = mid + 1;
      else hi = mid;
    }
    this.events.splice(lo, 0, event);
  }
}

/**
 * Everything the assertions read: one entry per grant, and each tenant's
 * backlog over time (steps asked for and not yet granted).
 */
export class GrantLog {
  readonly grants: (Grant & { seq: number })[] = [];
  readonly weights = new Map<string, number>();
  readonly rootStarts = new Map<string, { tenant: string; at: number }>();
  readonly rootEnds = new Map<string, { tenant: string; at: number }>();
  /**
   * Per tenant, its backlog after each change. Ordered by `seq` as well as
   * time: many things happen in one virtual instant, and "A took the key
   * before B had asked" must not read as A taking it while B waited.
   */
  private readonly backlog = new Map<string, { at: number; seq: number; waiting: number }[]>();
  private seq = 0;
  end = 0;
  parkedAtEnd = 0;
  openReservations = 0;
  rootsTotal = 0;

  constructor(
    readonly start: number,
    private readonly keys: Record<string, Omit<PolicySpec, 'pattern'>>,
  ) {}

  requested(tenant: string, at: number): void {
    this.bump(tenant, at, 1);
  }

  granted(grant: Grant): void {
    const seq = this.nextSeq();
    this.grants.push({ ...grant, seq });
    this.bump(grant.tenant, grant.at, -1, seq);
  }

  cancelled(tenant: string, at: number, steps: number): void {
    if (steps > 0) this.bump(tenant, at, -steps);
  }

  rootStarted(tenant: string, rootId: string, at: number): void {
    this.rootStarts.set(rootId, { tenant, at });
  }

  rootFinished(tenant: string, rootId: string, at: number): void {
    this.rootEnds.set(rootId, { tenant, at });
  }

  /** The tenants of the grants, in order, as one string: `ABAB…`. */
  order(): string {
    return this.grants.map((grant) => grant.tenant).join('');
  }

  /** Granted ÷ what the policy allowed, over the stretch where someone was always waiting. */
  utilization(key: string): number {
    const policy = this.keys[key]!;
    const rate = policy.refillAmount / policy.refillPeriodMs;
    const segments = this.segments([...this.backlog.keys()], 'any');
    let granted = 0;
    let allowed = 0;
    let previousEnd: number | null = null;
    for (const segment of segments) {
      granted += this.service(key, segment, () => 1, null);
      // A full bucket to start with; after that, only what an idle gap could
      // have refilled. Counting a whole bucket per stretch would let a
      // backlog that blinks empty for an instant hide wasted capacity.
      const carried = previousEnd === null ? policy.capacity : Math.min(policy.capacity, rate * (segment.fromAt - previousEnd));
      allowed += carried + rate * (segment.toAt - segment.fromAt);
      previousEnd = segment.toAt;
    }
    return allowed === 0 ? 1 : granted / allowed;
  }

  /** Each tenant's weighted service over the stretches where every one of `tenants` was waiting. */
  shares(tenants: string[], key: string): number[] {
    const segments = this.segments(tenants, 'all');
    return tenants.map((tenant) => segments.reduce((sum, segment) => sum + this.service(key, segment, (t) => 1 / this.weight(t), tenant), 0));
  }

  /** Jain's index of weighted service, over the stretches where every one of `tenants` was waiting. */
  jain(tenants: string[], key: string): number {
    const shares = this.shares(tenants, key);
    const total = shares.reduce((sum, share) => sum + share, 0);
    const squares = shares.reduce((sum, share) => sum + share * share, 0);
    return squares === 0 ? 1 : (total * total) / (tenants.length * squares);
  }

  /** The widest gap in weighted service between two tenants while both were waiting. */
  maxLag(a: string, b: string, key: string): number {
    let worst = 0;
    for (const { fromSeq, toSeq } of this.segments([a, b], 'all')) {
      let gap = 0;
      for (const grant of this.grants) {
        if (grant.key !== key || grant.seq <= fromSeq || grant.seq > toSeq) continue;
        if (grant.tenant === a) gap += grant.cost / this.weight(a);
        if (grant.tenant === b) gap -= grant.cost / this.weight(b);
        worst = Math.max(worst, Math.abs(gap));
      }
    }
    return worst;
  }

  waits(tenant: string): number[] {
    return this.grants.filter((grant) => grant.tenant === tenant).map((grant) => grant.at - grant.requestedAt);
  }

  waitP(tenant: string, p: number): number {
    const waits = this.waits(tenant).sort((x, y) => x - y);
    if (waits.length === 0) return 0;
    return waits[Math.min(waits.length - 1, Math.floor(p * waits.length))]!;
  }

  firstGrant(tenant: string): number | null {
    return this.grants.find((grant) => grant.tenant === tenant)?.at ?? null;
  }

  firstFinished(tenant: string): number | null {
    const ends = [...this.rootEnds.values()].filter((end) => end.tenant === tenant).map((end) => end.at);
    return ends.length === 0 ? null : Math.min(...ends);
  }

  finishedBy(tenant: string, at: number): number {
    return [...this.rootEnds.values()].filter((end) => end.tenant === tenant && end.at <= at).length;
  }

  /** The most charged on `key` in any window of `windowMs`, against what the policy allows in one. */
  busiestWindow(key: string, windowMs: number): { charged: number; allowed: number } {
    const policy = this.keys[key]!;
    const grants = this.grants.filter((grant) => grant.key === key);
    let charged = 0;
    let lo = 0;
    for (let hi = 0; hi < grants.length; hi += 1) {
      while (grants[hi]!.at - grants[lo]!.at >= windowMs) lo += 1;
      charged = Math.max(charged, grants.slice(lo, hi + 1).reduce((sum, grant) => sum + grant.cost, 0));
    }
    // Discrete refill: a window can straddle one more refill than its length implies.
    const refills = Math.ceil(windowMs / policy.refillPeriodMs) + 1;
    return { charged, allowed: policy.capacity + policy.refillAmount * refills };
  }

  private weight(tenant: string): number {
    return this.weights.get(tenant) ?? 1;
  }

  /** Grants after `fromSeq` up to and including `toSeq`: the grant that empties a backlog counts. */
  private service(key: string, segment: Segment, scale: (tenant: string) => number, tenant: string | null): number {
    return this.grants
      .filter(
        (grant) =>
          grant.key === key && grant.seq > segment.fromSeq && grant.seq <= segment.toSeq && (tenant === null || grant.tenant === tenant),
      )
      .reduce((sum, grant) => sum + grant.cost * scale(grant.tenant), 0);
  }

  private nextSeq(): number {
    this.seq += 1;
    return this.seq;
  }

  private bump(tenant: string, at: number, by: number, seq = this.nextSeq()): void {
    const series = this.backlog.get(tenant) ?? [];
    const last = series.at(-1)?.waiting ?? 0;
    series.push({ at, seq, waiting: last + by });
    this.backlog.set(tenant, series);
  }

  /** Stretches where every one (`all`) or at least one (`any`) of `tenants` had a step waiting. */
  private segments(tenants: string[], mode: 'all' | 'any'): Segment[] {
    const changes = tenants
      .flatMap((tenant) => (this.backlog.get(tenant) ?? []).map((point) => ({ ...point, tenant })))
      .sort((a, b) => a.seq - b.seq);
    const current = new Map<string, number>();
    const segments: Segment[] = [];
    let opened: { at: number; seq: number } | null = null;
    for (const change of changes) {
      current.set(change.tenant, change.waiting);
      const waiting = tenants.map((tenant) => (current.get(tenant) ?? 0) > 0);
      const on = mode === 'all' ? waiting.every(Boolean) : waiting.some(Boolean);
      if (on && opened === null) opened = { at: change.at, seq: change.seq };
      if (!on && opened !== null) {
        segments.push({ fromAt: opened.at, fromSeq: opened.seq, toAt: change.at, toSeq: change.seq });
        opened = null;
      }
    }
    if (opened !== null) segments.push({ fromAt: opened.at, fromSeq: opened.seq, toAt: this.end, toSeq: this.seq });
    return segments;
  }
}

interface Segment {
  fromAt: number;
  fromSeq: number;
  toAt: number;
  toSeq: number;
}

function withHorizon(policy: Omit<PolicySpec, 'pattern'>): Omit<PolicySpec, 'pattern'> {
  return { horizonMs: 0, ...policy };
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

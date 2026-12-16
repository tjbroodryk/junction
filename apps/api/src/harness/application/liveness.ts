import { type BeforeApplicationShutdown, Inject, Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { POD_ID } from '../../kernel/index.js';
import { Harness } from './harness.js';
import { CONTINUATION_SCHEDULER, HARNESS_STORE, type ContinuationScheduler, type HarnessStore } from './ports.js';

/**
 * How a pod proves it is alive, and how the others find out it is not.
 *
 * A pod holds something that lives exactly as long as it does — a Postgres
 * session lock, an exclusive RabbitMQ queue — and the others ask the backend
 * whether it is still held. The answer, unlike a lease, arrives in seconds
 * and does not wait for a timer to run out.
 *
 * An adapter only answers "who has gone". Voiding a gone pod's leases and
 * waking its runs is the `Reaper`'s, the same for every adapter.
 */
export interface PodLiveness {
  /** Stored with each registration, so a pod is only ever checked by the adapter that registered it. */
  readonly kind: string;
  /**
   * False when there is nothing to prove or ask: the pod neither registers
   * nor checks the others, and is left to its leases.
   */
  readonly watches: boolean;
  /**
   * Proves this pod alive until `stop` or its death. Returns what another
   * pod needs to check it, which the registry keeps. Throws when the backend
   * cannot be reached; the caller tries again.
   */
  start(podId: string, events: LivenessEvents): Promise<Record<string, unknown>>;
  /** Of these pods, all registered by this adapter, those known to have gone. One it cannot tell about is not gone. */
  departed(pods: readonly RegisteredPod[]): Promise<string[]>;
  stop(): Promise<void>;
}

export interface LivenessEvents {
  /** A pod the backend saw go, pushed when it can. A hint: it is checked with `departed` before anything is reaped. */
  departed(podId: string): void;
  /** This pod can no longer prove it is alive, so another may reap it at any moment. */
  lost(): void;
  /** Proving it again, after `lost`, under new metadata. */
  restored(meta: Record<string, unknown>): void;
}

export const POD_LIVENESS = Symbol('PodLiveness');

/**
 * No liveness beyond the leases: a pod that dies is noticed when its run
 * and frame leases run out and the sweeper next looks. For a deployment
 * whose Postgres sits behind a transaction-mode pooler and that runs no
 * RabbitMQ, and for Lambda, where a pod holds no connection between
 * invocations. Shorter leases (`JUNCTION_RUN_LEASE_MS`,
 * `JUNCTION_FRAME_LEASE_MS`) shorten the wait.
 */
export class NoopPodLiveness implements PodLiveness {
  readonly kind = 'lease';
  readonly watches = false;

  async start(): Promise<Record<string, unknown>> {
    return {};
  }

  async departed(): Promise<string[]> {
    return [];
  }

  async stop(): Promise<void> {}
}

export interface RegisteredPod {
  id: string;
  liveness: string;
  meta: Record<string, unknown>;
  registeredAt: Date;
}

/** The pods there are, and how each is checked. */
export interface PodRegistry {
  /** Writes or replaces a pod's registration. */
  put(pod: { id: string; liveness: string; meta: Record<string, unknown> }): Promise<RegisteredPod>;
  list(liveness: string): Promise<RegisteredPod[]>;
  /** Removes a registration, only if it is still the one given: a pod that registered again since keeps its row. */
  remove(pod: Pick<RegisteredPod, 'id' | 'registeredAt'>): Promise<boolean>;
}

export const POD_REGISTRY = Symbol('PodRegistry');

export interface PodLifecycleOptions {
  /** How often each pod asks after the others. */
  checkEveryMs: number;
  /** How long a shutting-down pod lets its steps finish before handing them over. */
  graceMs: number;
}

export const POD_LIFECYCLE_OPTIONS = Symbol('PodLifecycleOptions');

/** Most frames reclaimed in one pass; a pod with more is reaped again on the next check. */
const BATCH = 200;

/**
 * What happens to a pod that has gone: each frame it was running becomes a
 * retry due now (fenced, so two reapers change it once), each run lease it
 * held is dropped, and each of those runs is woken. Its registration goes
 * last, so a reaper that dies halfway leaves the pod to be reaped again.
 */
@Injectable()
export class Reaper {
  private readonly logger = new Logger(Reaper.name);

  constructor(
    @Inject(HARNESS_STORE) private readonly store: HarnessStore,
    @Inject(POD_REGISTRY) private readonly registry: PodRegistry,
    @Inject(CONTINUATION_SCHEDULER) private readonly scheduler: ContinuationScheduler,
    private readonly harness: Harness,
  ) {}

  async reap(pod: Pick<RegisteredPod, 'id' | 'registeredAt'>): Promise<{ frames: number; runs: number }> {
    let frames = 0;
    for (;;) {
      const running = await this.store.framesRunningOn(pod.id, BATCH);
      let reclaimed = 0;
      for (const frame of running) {
        if (await this.harness.reclaimLostFrame(frame, `The pod running this step (${pod.id}) has gone.`)) reclaimed += 1;
      }
      frames += reclaimed;
      if (running.length < BATCH || reclaimed === 0) break;
    }
    const runs = await this.store.releaseRunsHeldBy(pod.id);
    for (const runId of runs) await this.scheduler.wake(runId);
    await this.registry.remove(pod);
    if (frames + runs.length > 0) this.logger.log(`reaped ${pod.id}: ${frames} step(s) retried, ${runs.length} run(s) released`);
    return { frames, runs: runs.length };
  }
}

/**
 * This pod: registered while it runs, watching the others, and handing its
 * work back when it stops.
 *
 * At boot it starts proving it is alive and registers how. Every
 * `checkEveryMs` it asks the adapter which of the other registered pods have
 * gone and reaps them. On shutdown it stops taking runs, gives running steps
 * `graceMs` to finish, hands over what has not, and reaps itself so nothing
 * it held waits on a lease. If it loses its own liveness it hands its steps
 * over at once, since another pod may already be reaping it.
 *
 * Starting is not awaited past a failure: a backend that is down at boot
 * should not keep the API from serving. It is retried, and until it works
 * this pod is covered by the leases and the sweeper as before.
 */
@Injectable()
export class PodLifecycle implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly logger = new Logger(PodLifecycle.name);
  private registration: RegisteredPod | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private retryDelayMs = 1_000;
  private checking = false;
  private stopping = false;

  constructor(
    private readonly harness: Harness,
    private readonly reaper: Reaper,
    @Inject(POD_ID) private readonly podId: string,
    @Inject(POD_LIVENESS) private readonly liveness: PodLiveness,
    @Inject(POD_REGISTRY) private readonly registry: PodRegistry,
    @Inject(CONTINUATION_SCHEDULER) private readonly scheduler: ContinuationScheduler,
    @Inject(POD_LIFECYCLE_OPTIONS) private readonly options: PodLifecycleOptions,
  ) {}

  onApplicationBootstrap(): void {
    // A Lambda container is frozen and dropped without a word, so a pod
    // that registered there would leave a row nobody can reap.
    if (!this.liveness.watches) return;
    void this.begin();
    this.timer = setInterval(() => void this.check(), this.options.checkEveryMs);
  }

  async beforeApplicationShutdown(): Promise<void> {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    if (this.retry) clearTimeout(this.retry);
    // Not awaited first: it settles as the advances finish, and `shutdown` is
    // what bounds how long that may take.
    const deliveries = this.scheduler.stopReceiving?.() ?? Promise.resolve();
    const { handedOver } = await this.harness.shutdown(this.options.graceMs);
    await deliveries.catch(() => undefined);
    if (handedOver > 0) this.logger.log(`handed ${handedOver} step(s) over on the way out`);
    // Whatever could not be handed back — a write that failed, a lease still
    // held — is reaped here rather than left to time out.
    const self = this.registration ?? { id: this.podId, registeredAt: new Date() };
    await this.reaper.reap(self).catch((error: unknown) => this.logger.warn(`could not release this pod's work: ${String(error)}`));
    await this.liveness.stop().catch(() => undefined);
  }

  /** Asks after every other pod of this kind; reaps the ones gone. One check at a time. */
  async check(): Promise<number> {
    if (!this.registration || this.checking || this.stopping) return 0;
    this.checking = true;
    try {
      const others = (await this.registry.list(this.liveness.kind)).filter((pod) => pod.id !== this.podId);
      if (others.length === 0) return 0;
      const gone = new Set(await this.liveness.departed(others));
      for (const pod of others) if (gone.has(pod.id)) await this.reaper.reap(pod);
      return gone.size;
    } catch (error) {
      this.logger.warn(`liveness check failed: ${String(error)}`);
      return 0;
    } finally {
      this.checking = false;
    }
  }

  private async begin(): Promise<void> {
    if (this.stopping) return;
    try {
      const meta = await this.liveness.start(this.podId, {
        departed: () => void this.check(),
        lost: () => this.lost(),
        restored: (restored) => void this.register(restored),
      });
      await this.register(meta);
      this.retryDelayMs = 1_000;
    } catch (error) {
      this.logger.warn(`could not start ${this.liveness.kind} liveness, retrying in ${this.retryDelayMs / 1000}s: ${String(error)}`);
      this.retry = setTimeout(() => void this.begin(), this.retryDelayMs);
      this.retryDelayMs = Math.min(this.retryDelayMs * 2, 30_000);
    }
  }

  private async register(meta: Record<string, unknown>): Promise<void> {
    if (this.stopping) return;
    this.registration = await this.registry.put({ id: this.podId, liveness: this.liveness.kind, meta });
  }

  private lost(): void {
    if (this.stopping) return;
    this.registration = null;
    const handed = this.harness.handOver('the pod running it lost its liveness');
    this.logger.warn(`lost ${this.liveness.kind} liveness; handed ${handed} step(s) over`);
  }
}

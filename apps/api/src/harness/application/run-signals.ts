import { Inject, Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { EVENT_BUS, PUBLISHED_EVENTS, type EventBus, type PublishedEvents } from '../../event-bus/application/event-bus.js';
import type { NewBusEvent } from '../../event-bus/domain/bus-event.js';
import type { Run } from '../domain/run.js';
import { HarnessEvents, stepEvent, streamAppended } from './events.js';
import { RUN_WATCHER_REGISTRY, type RunWatcherRegistry } from './ports.js';

/** What a signal needs of the run it is about. */
type RunRef = Pick<Run, 'id' | 'tenantId' | 'rootRunId'>;

/** How often this pod says which runs it still follows, and how long that holds. */
const WATCHER_HEARTBEAT_MS = 10_000;
const WATCHER_TTL_MS = 30_000;
/** How long a "which pods elsewhere read this run" answer is reused. */
const WATCHED_CACHE_MS = 1_000;
/**
 * When a new watch reloads once more after its first read. A writer deciding
 * who to tell may be using an answer from just before the watch registered,
 * for up to WATCHED_CACHE_MS; past this, every writer knows of it.
 */
const SETTLE_MS = WATCHED_CACHE_MS + 1_000;
/** How long signals are gathered before going out: the readers' own gap between reads, so it adds nothing they would see. */
const SIGNAL_BATCH_MS = 150;
/** How soon a failed registration or heartbeat is tried again: until then, other pods do not know to tell this one. */
const REGISTER_RETRY_MS = 1_000;
/** The durable events a reader is woken by; the publishing pod relays them. */
const RELAYED = /^(run|interrupt)\./;

/**
 * Wakes whatever on this pod is following a run when anything about that run
 * moves — on whichever pod it moved. Readers read when woken and not
 * otherwise: there is no timer behind this.
 *
 * What wakes them: the run's and its interrupts' events, the chunks a step
 * streams and a step starting or ending — all sent only to the pods
 * following the run, by the pod where it happened. A run's durable events
 * are heard as this pod publishes them (`PublishedEvents`), not off the bus:
 * every pod hearing every event in the deployment cost more than the work
 * it was about. This pod records which runs it follows (`RunWatcherRegistry`,
 * heartbeated), wakes its own readers directly, and sends to pods elsewhere
 * in batches, gathered for SIGNAL_BATCH_MS with the latest per run and
 * event, one addressed batch per pod.
 *
 * What would leave a reader unwoken, and what covers it:
 * - A signal missed while this pod's listener was reconnecting: the bus
 *   says so, and every watch here reloads once (`resync`).
 * - A writer that had not yet heard of a new watch: the watch reloads once,
 *   SETTLE_MS after it starts.
 * - A writer that could not read the registry: it tells every pod.
 * - This pod's heartbeat lapsing, or a new watch failing to register, so
 *   others stopped or never started telling it: it is tried again within
 *   REGISTER_RETRY_MS, and once it succeeds every watch reloads once.
 */
@Injectable()
export class RunSignals implements OnModuleDestroy {
  private readonly logger = new Logger(RunSignals.name);
  private readonly watchers = new Map<string, Set<RunWatch>>();
  private readonly watched = new Map<string, { at: number; pods: Promise<string[] | null> }>();
  /** pod id → what it is about (a step's chunks, a step's state) → the latest signal of it, waiting to go out. */
  private readonly pending = new Map<string, Map<string, NewBusEvent>>();
  private batch: ReturnType<typeof setTimeout> | null = null;
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private heartbeatFailing = false;
  private retry: ReturnType<typeof setTimeout> | null = null;

  constructor(
    @Inject(EVENT_BUS) private readonly bus: EventBus,
    @Inject(RUN_WATCHER_REGISTRY) private readonly registry: RunWatcherRegistry,
    @Inject(PUBLISHED_EVENTS) published: PublishedEvents,
  ) {
    bus.subscribe({
      name: 'run-signals',
      delivery: 'broadcast',
      // Signals only: a run's events come addressed from the pod that
      // published them (`relay`), or, when it could not tell who is
      // reading, as a signal to every pod.
      signalsOnly: true,
      topics: ['run.*', 'interrupt.*', 'stream.*', 'step.*'],
      handle: (event) => this.route(event.type, event.key, event.payload),
      resync: () => this.resync('the event listener reconnected'),
    });
    published.onPublished((events) => this.relay(events));
  }

  /**
   * Start watching before the first read, so a change that lands between the
   * read and the wait is not missed: it marks the watch, and the next wait
   * returns at once.
   */
  watch(runId: string, options: { endOnly?: boolean } = {}): RunWatch {
    const settle = setTimeout(() => watch.poke({ kind: 'state' }), SETTLE_MS);
    settle.unref?.();
    // End only: woken by the run finishing, and by anything that means that
    // may have been missed, not by it parking, its steps, its interrupts or
    // its children moving.
    const filter = options.endOnly ? (nudge: Nudge) => nudge.kind === 'state' && (nudge.type === undefined || (RUN_ENDED.has(nudge.type) && nudge.runId === runId)) : undefined;
    const watch = new RunWatch(() => {
      clearTimeout(settle);
      const set = this.watchers.get(runId);
      set?.delete(watch);
      if (set?.size !== 0) return;
      this.watchers.delete(runId);
      void this.registry.release(this.podId, [runId]).catch((error: unknown) => this.logger.debug(`Could not release a watch: ${String(error)}`));
    }, filter);
    const set = this.watchers.get(runId);
    if (set) {
      set.add(watch);
      return watch;
    }
    this.watchers.set(runId, new Set([watch]));
    void this.registry.heartbeat(this.podId, [runId], WATCHER_TTL_MS).catch((error: unknown) => {
      // Nobody elsewhere will tell this pod about the run until it is
      // registered: the next beat comes soon, and reloads every watch.
      this.logger.warn(`Could not register a watch: ${String(error)}`);
      this.failing();
    });
    this.heartbeat ??= setInterval(() => void this.beat(), WATCHER_HEARTBEAT_MS);
    this.heartbeat.unref?.();
    return watch;
  }

  /**
   * Events this pod has just published: its own readers woken now, and pods
   * elsewhere following the run, or its root, in the next batch.
   */
  private relay(events: readonly NewBusEvent[]): void {
    const relayed: { run: RunRef; event: NewBusEvent }[] = [];
    for (const event of events) {
      if (!event.key || !RELAYED.test(event.type)) continue;
      const root = typeof event.payload.rootRunId === 'string' ? event.payload.rootRunId : event.key;
      // A root run just made: nobody elsewhere has its id yet to follow it,
      // and asking would cache "no one" for a reader about to register.
      if (event.type === HarnessEvents.RunCreated && root === event.key) {
        this.route(event.type, event.key, event.payload);
        continue;
      }
      relayed.push({ run: { id: event.key, tenantId: event.tenantId ?? '', rootRunId: root }, event });
    }
    if (relayed.length === 0) return;
    void (async () => {
      await this.primeWatched(relayed.map(({ run }) => run));
      for (const { run, event } of relayed) await this.send(run, event, `${event.type}:${event.key}`);
    })().catch((error: unknown) => this.logger.warn(`Could not relay ${events.length} event(s): ${String(error)}`));
  }

  /**
   * Many runs at once (a scope cancelled): one ask for all of them. When
   * nobody elsewhere follows any, the usual case, that answers each;
   * otherwise each is asked on its own as it goes out.
   */
  private async primeWatched(runs: readonly RunRef[]): Promise<void> {
    const now = Date.now();
    const unknown = runs.filter((run) => {
      const cached = this.watched.get(run.id);
      return !cached || now - cached.at >= WATCHED_CACHE_MS;
    });
    if (unknown.length < 2) return;
    const pods = await this.registry.watchersElsewhere(this.podId, [...new Set(unknown.flatMap((run) => [run.id, run.rootRunId]))]).catch(() => null);
    if (pods?.length !== 0) return;
    for (const run of unknown) this.watched.set(run.id, { at: now, pods: Promise.resolve([]) });
  }

  get podId(): string {
    return this.bus.podId;
  }

  /** A step's log grew. */
  async appended(run: Run, attemptId: string, seq: number): Promise<void> {
    await this.send(run, streamAppended(run, attemptId, seq), `stream:${attemptId}`);
  }

  /** A step's attempt started, or ended however it ended (done, failed, parked, to be retried). */
  async stepMoved(run: RunRef, frameId: string, phase: 'started' | 'ended'): Promise<void> {
    await this.send(run, stepEvent(run, frameId, phase), `step:${frameId}`);
  }

  /** Every watch here reloads once: something it should have heard may have gone by unheard. */
  resync(why: string): void {
    this.logger.log(`resyncing ${this.watchers.size} watched run(s): ${why}`);
    for (const set of this.watchers.values()) for (const watch of set) watch.poke({ kind: 'state' });
  }

  /**
   * Readers on this pod are woken here; pods elsewhere following the run or
   * its root get it in the next batch, the latest per `about`.
   */
  private async send(run: RunRef, event: NewBusEvent, about: string): Promise<void> {
    this.route(event.type, event.key, event.payload);
    const pods = await this.watchersElsewhere(run);
    // Unsure who is reading: tell everyone. A needless signal is cheaper than
    // a reader that is never woken.
    if (pods === null) return this.bus.signal([event]);
    for (const podId of pods) {
      const latest = this.pending.get(podId) ?? new Map<string, NewBusEvent>();
      latest.set(about, event);
      this.pending.set(podId, latest);
    }
    if (this.pending.size === 0 || this.batch) return;
    this.batch = setTimeout(() => void this.flush().catch((error: unknown) => this.logger.warn(`Could not send signals: ${String(error)}`)), SIGNAL_BATCH_MS);
  }

  /**
   * Sends what is gathered now. The executor calls it when a turn's stream
   * ends, so a Lambda frozen after its advance is not holding the last of it.
   */
  async flush(): Promise<void> {
    if (this.batch) clearTimeout(this.batch);
    this.batch = null;
    if (this.pending.size === 0) return;
    const batches = [...this.pending].map(([podId, steps]) => ({ podId, events: [...steps.values()] }));
    this.pending.clear();
    await this.bus.signalTo(batches);
  }

  async onModuleDestroy(): Promise<void> {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    await this.flush().catch(() => undefined);
    await this.registry.release(this.podId, [...this.watchers.keys()]).catch(() => undefined);
  }

  /** Null when the registry could not be asked. */
  private watchersElsewhere(run: RunRef): Promise<string[] | null> {
    const now = Date.now();
    const cached = this.watched.get(run.id);
    if (cached && now - cached.at < WATCHED_CACHE_MS) return cached.pods;
    const pods = this.registry.watchersElsewhere(this.podId, [...new Set([run.id, run.rootRunId])]).catch(() => null);
    this.watched.set(run.id, { at: now, pods });
    return pods;
  }

  private async beat(): Promise<void> {
    const now = Date.now();
    for (const [runId, entry] of this.watched) if (now - entry.at >= WATCHED_CACHE_MS) this.watched.delete(runId);
    if (this.watchers.size === 0) {
      if (this.heartbeat) clearInterval(this.heartbeat);
      this.heartbeat = null;
      return;
    }
    try {
      await this.registry.heartbeat(this.podId, [...this.watchers.keys()], WATCHER_TTL_MS);
      // Lapsed meanwhile, other pods may have stopped telling us anything.
      if (this.heartbeatFailing) this.resync('the watch heartbeat recovered');
      this.heartbeatFailing = false;
    } catch (error) {
      this.logger.warn(`Could not heartbeat watches: ${String(error)}`);
      this.failing();
    }
  }

  /** Other pods may not know to tell this one: beat again soon rather than at the next interval. */
  private failing(): void {
    this.heartbeatFailing = true;
    if (this.retry) return;
    this.retry = setTimeout(() => {
      this.retry = null;
      void this.beat();
    }, REGISTER_RETRY_MS);
    this.retry.unref?.();
  }

  private route(type: string, key: string | null, payload: Record<string, unknown>): void {
    const nudge = nudgeOf(type, key, payload);
    if (key) this.poke(key, nudge);
    // And the root, so whoever follows a whole tree hears its children.
    const root = payload.rootRunId;
    if (typeof root === 'string' && root !== key) this.poke(root, nudge);
  }

  private poke(runId: string, nudge: Nudge): void {
    for (const watch of this.watchers.get(runId) ?? []) watch.poke(nudge);
  }
}

const RUN_ENDED: ReadonlySet<string> = new Set([HarnessEvents.RunCompleted, HarnessEvents.RunFailed, HarnessEvents.RunCancelled]);

/**
 * The fewest milliseconds between two returns of one watch. The model flushes
 * every 50ms; a reader that went to the store on each would hold a pool
 * connection per open stream, so a burst of flushes is one read.
 */
const MIN_GAP_MS = 150;

/**
 * Chunks reached a step's log (`stream.appended`), or anything else about the
 * run moved: an event of `type` about `runId`, or, with neither, something
 * that may have been missed.
 */
export type Nudge = { kind: 'stream'; runId: string; attemptId: string; seq: number } | { kind: 'state'; type?: string; runId?: string | null };

function nudgeOf(type: string, key: string | null, payload: Record<string, unknown>): Nudge {
  const { attemptId, seq } = payload;
  if (type.startsWith('stream.') && key && typeof attemptId === 'string') {
    return { kind: 'stream', runId: key, attemptId, seq: typeof seq === 'number' ? seq : 0 };
  }
  return { kind: 'state', type, runId: key };
}

/** What moved since the watch last returned: its nudges, gathered. */
export interface WatchNudge {
  /** Something other than chunks moved: the rows are worth reading again. */
  state: boolean;
  /** Steps whose chunk log grew, by step id, with the run and the last seq flushed. */
  streams: ReadonlyMap<string, { runId: string; seq: number }>;
}

export class RunWatch {
  private state = false;
  private streams = new Map<string, { runId: string; seq: number }>();
  private notify: (() => void) | null = null;
  private stop: (() => void) | null = null;
  private lastReturned = Date.now();

  constructor(
    private readonly onClose: () => void,
    /** Which nudges wake it; all of them without. */
    private readonly filter?: (nudge: Nudge) => boolean,
  ) {}

  poke(nudge: Nudge): void {
    if (this.filter && !this.filter(nudge)) return;
    if (nudge.kind === 'state') this.state = true;
    else if ((this.streams.get(nudge.attemptId)?.seq ?? -1) < nudge.seq) this.streams.set(nudge.attemptId, { runId: nudge.runId, seq: nudge.seq });
    this.notify?.();
  }

  /**
   * Resolves with what moved, no sooner than MIN_GAP_MS after it last did.
   * Nothing moving means it does not resolve: there is no timer to read on regardless.
   */
  next(signal?: AbortSignal): Promise<WatchNudge> {
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', finish);
        this.notify = null;
        this.stop = null;
        this.lastReturned = Date.now();
        const moved: WatchNudge = { state: this.state, streams: this.streams };
        this.state = false;
        this.streams = new Map();
        resolve(moved);
      };
      // Something moved: hold it until the gap has passed, gathering whatever
      // else lands meanwhile.
      const due = () => {
        this.notify = null;
        const wait = this.lastReturned + MIN_GAP_MS - Date.now();
        if (wait <= 0) finish();
        else timer = setTimeout(finish, wait);
      };
      if (signal?.aborted) return finish();
      signal?.addEventListener('abort', finish, { once: true });
      this.stop = finish;
      if (this.state || this.streams.size > 0) return due();
      this.notify = due;
    });
  }

  close(): void {
    this.stop?.();
    this.onClose();
  }
}

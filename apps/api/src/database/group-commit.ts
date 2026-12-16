import { Metrics } from '../observability/metrics.js';

interface Waiting<In, Out> {
  input: In;
  keys: readonly string[];
  arrived: number;
  resolve: (out: Out) => void;
  reject: (error: unknown) => void;
}

/**
 * Writes sent as soon as there is room, and those that arrive while
 * `concurrency` batches are out sent together in the next: group commit. An
 * idle pod's write waits for nothing; a busy one's go as fewer statements and
 * commits. With at least `waitFrom` batches already out, a short one waits
 * up to `maxWaitMs` for others to join it, so a busy pod with room to spare
 * still batches; with fewer, nothing waits, so a lone run's writes, a few
 * out at once, pay nothing for it. Unlike `Coalescer`, which holds writes to
 * the end of the turn, a write is held at most that long.
 *
 * `keysOf` names the rows a write locks that others may lock too (a
 * resolution's run). A write whose rows a batch out holds stays queued until
 * it commits, rather than going out to wait on that lock holding its other
 * rows meanwhile, which is how batches came to queue in chains behind each
 * other. And a batch takes, past `maxBatch`, every write queued on rows it
 * already has: a fan-out's answers go in one statement, the run's row taken
 * once.
 *
 * `send` answers one result per input, in order. A batch that fails is sent
 * again one input at a time, so a bad write fails its own caller and nobody
 * else's. Nothing is answered before its statement is: a pod that goes with
 * writes queued leaves their callers with an error, never a false success.
 */
export class GroupCommit<In, Out> {
  private queue: Waiting<In, Out>[] = [];
  private inFlight = 0;
  private waiting: ReturnType<typeof setTimeout> | null = null;
  /** Keys of the batches out, each with how many hold it. */
  private readonly held = new Map<string, number>();

  constructor(
    private readonly send: (inputs: In[]) => Promise<Out[]>,
    private readonly options: {
      /** The metrics' label: which writes these are. */
      kind: string;
      concurrency: number;
      maxBatch: number;
      maxWaitMs: number;
      waitFrom: number;
      keysOf?: (input: In) => readonly string[];
    },
  ) {}

  add(input: In): Promise<Out> {
    Metrics.GroupCommitSlotsTaken.observe({ kind: this.options.kind }, this.inFlight);
    return new Promise<Out>((resolve, reject) => {
      this.queue.push({ input, keys: this.options.keysOf?.(input) ?? [], arrived: performance.now(), resolve, reject });
      this.pump();
    });
  }

  private pump(): void {
    while (this.inFlight < this.options.concurrency && this.queue.length > 0) {
      // With none out there is nothing to wait for company behind, whatever `waitFrom` says.
      if (this.inFlight >= Math.max(1, this.options.waitFrom) && this.queue.length < this.options.maxBatch && this.options.maxWaitMs > 0) {
        this.waiting ??= setTimeout(() => {
          this.waiting = null;
          if (this.inFlight < this.options.concurrency && this.queue.length > 0) this.sendNext();
          this.pump();
        }, this.options.maxWaitMs);
        return;
      }
      // Everything queued is on rows a batch out holds: it goes when that one commits.
      if (!this.sendNext()) return;
    }
  }

  private sendNext(): boolean {
    const batch = this.cut();
    if (batch.length === 0) return false;
    const sent = performance.now();
    Metrics.GroupCommitBatchSize.observe({ kind: this.options.kind }, batch.length);
    for (const item of batch) Metrics.GroupCommitQueued.observe({ kind: this.options.kind }, (sent - item.arrived) / 1_000);
    const keys = batch.flatMap((item) => item.keys);
    for (const key of keys) this.held.set(key, (this.held.get(key) ?? 0) + 1);
    this.inFlight += 1;
    void this.sendAll(batch).finally(() => {
      for (const key of keys) {
        const left = this.held.get(key)! - 1;
        if (left === 0) this.held.delete(key);
        else this.held.set(key, left);
      }
      this.inFlight -= 1;
      this.pump();
    });
    return true;
  }

  /** The next batch, taken out of the queue; the rest keep their order. */
  private cut(): Waiting<In, Out>[] {
    const taken = new Set<Waiting<In, Out>>();
    const keys = new Set<string>();
    for (const item of this.queue) {
      if (taken.size >= this.options.maxBatch) break;
      if (item.keys.some((key) => this.held.has(key))) continue;
      taken.add(item);
      for (const key of item.keys) keys.add(key);
    }
    for (const item of this.queue) {
      if (!taken.has(item) && item.keys.length > 0 && item.keys.every((key) => keys.has(key))) taken.add(item);
    }
    this.queue = this.queue.filter((item) => !taken.has(item));
    return [...taken];
  }

  private async sendAll(waiting: Waiting<In, Out>[]): Promise<void> {
    try {
      const outs = await this.send(waiting.map((item) => item.input));
      waiting.forEach((item, index) => item.resolve(outs[index] as Out));
    } catch (error) {
      if (waiting.length === 1) return waiting[0]!.reject(error);
      await Promise.all(waiting.map((item) => this.send([item.input]).then(([out]) => item.resolve(out as Out), item.reject)));
    }
  }
}

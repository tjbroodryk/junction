import type { LoggedChunk, StreamLog } from '../../application/stream-log.js';

export class MemoryStreamLog implements StreamLog {
  readonly chunks = new Map<string, LoggedChunk[]>();
  private readonly written = new Map<string, { runId: string; at: number }>();

  constructor(
    private readonly now: () => number = Date.now,
    /** Whether a run has finished; without one, every run counts as finished. */
    private readonly finished: (runId: string) => Promise<boolean> = async () => true,
  ) {}

  async append(attemptId: string, runId: string, chunks: LoggedChunk[]): Promise<void> {
    const existing = this.chunks.get(attemptId) ?? [];
    existing.push(...chunks);
    this.chunks.set(attemptId, existing);
    this.written.set(attemptId, { runId, at: this.now() });
  }

  async prune(before: Date, limit: number): Promise<number> {
    let pruned = 0;
    for (const [attemptId, { runId, at }] of this.written) {
      if (pruned >= limit) break;
      if (at >= before.getTime() || !(await this.finished(runId))) continue;
      this.chunks.delete(attemptId);
      this.written.delete(attemptId);
      pruned += 1;
    }
    return pruned;
  }

  async read(attemptId: string, afterSeq: number): Promise<LoggedChunk[] | null> {
    return this.chunks.get(attemptId)?.filter((entry) => entry.seq > afterSeq) ?? null;
  }

  async lastSeqs(attemptIds: string[]): Promise<Map<string, number>> {
    const found = new Map<string, number>();
    for (const attemptId of attemptIds) {
      const last = this.chunks.get(attemptId)?.at(-1);
      if (last) found.set(attemptId, last.seq);
    }
    return found;
  }
}

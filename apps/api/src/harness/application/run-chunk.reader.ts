import { Inject, Injectable } from '@nestjs/common';
import type { UIMessageChunk } from 'ai';
import { Metrics } from '../../observability/metrics.js';
import { isModelCall } from '../domain/orchestrator.js';
import { isTerminalRun } from '../domain/run.js';
import { attemptIdOf } from '../domain/llm.js';
import { HARNESS_STORE, type HarnessStore } from './ports.js';
import { RunSignals, type RunWatch } from './run-signals.js';
import { AttemptChunks } from './attempt-chunks.js';

export interface FollowOptions {
  after?: string | null;
  signal?: AbortSignal;
}

export interface ChunkEvent {
  /** `<frameId>:<attemptId>:<seq>`, what a client sends back as `Last-Event-ID`. */
  id: string;
  chunk: UIMessageChunk;
}

/**
 * Follows a run's model output as AI SDK UI message chunks.
 *
 * Reads the chunk log of each model call frame (`agent.llm`, `agent.extract`) as it appears, so a client attached
 * before the model has said anything sees the first token when it lands and a
 * client that reconnects with a `Last-Event-ID` gets exactly what it missed.
 * Each turn is its own message, `start` to `finish`, as the model streamed
 * it. What the run is waiting on is not here: that is `/events`.
 *
 * Woken by `RunSignals` (a chunk flushed, a step started or ended, the run
 * or one of its interrupts moved, on any pod) and only then: a run waiting
 * on its caller costs its reader nothing.
 */
@Injectable()
export class RunChunkReader {
  constructor(
    @Inject(HARNESS_STORE) private readonly store: HarnessStore,
    private readonly turns: AttemptChunks,
    private readonly signals: RunSignals,
  ) {}

  /** Yields chunks until the run finishes. `after` resumes from a `Last-Event-ID`. */
  async *follow(runId: string, options: FollowOptions = {}): AsyncGenerator<ChunkEvent> {
    const watch = this.signals.watch(runId);
    if (options.after) Metrics.StreamReconnects.inc({});
    Metrics.StreamReaders.inc({});
    try {
      yield* this.following(runId, options, watch);
    } finally {
      watch.close();
      Metrics.StreamReaders.dec({});
    }
  }

  private async *following(runId: string, options: FollowOptions, watch: RunWatch): AsyncGenerator<ChunkEvent> {
    const resumed = parseLastEventId(options.after ?? null);
    let frameId: string | null = resumed.frameId;
    let currentAttempt: string | null = resumed.attemptId;
    let seq = resumed.seq;
    let state: Awaited<ReturnType<HarnessStore['loadRunState']>> = null;

    for (;;) {
      if (options.signal?.aborted) return;
      // Chunks of the attempt being read need only the log. The rows are read
      // again when something else moved: a step started or ended, a new
      // turn, the run or an interrupt.
      if (!state) {
        state = await this.store.loadRunState(runId);
        if (!state) return;
      }
      const { frames } = state;

      const turns = frames.filter((frame) => isModelCall(frame.kind)).sort((a, b) => a.seq - b.seq);
      const attemptIds = turns.map(attemptIdOf).filter((id): id is string => id !== null);

      if (currentAttempt === null) {
        currentAttempt = attemptIds[0] ?? null;
        frameId = turns.find((frame) => attemptIdOf(frame) === currentAttempt)?.id ?? null;
        seq = 0;
      } else if (!attemptIds.includes(currentAttempt)) {
        // The attempt being read was replaced. Carry on with the frame's new
        // attempt, saying so, rather than starting the run over.
        const replaced = turns.find((frame) => frame.id === frameId);
        const next = replaced ? attemptIdOf(replaced) : null;
        if (replaced && next) {
          yield {
            id: `${replaced.id}:${next}:retry`,
            chunk: { type: 'data-junction-retry', data: { frameId: replaced.id, abandonedAttemptId: currentAttempt, attemptId: next, attempt: replaced.attempt } } as UIMessageChunk,
          };
          currentAttempt = next;
        } else {
          currentAttempt = attemptIds[0] ?? null;
          frameId = turns.find((frame) => attemptIdOf(frame) === currentAttempt)?.id ?? null;
        }
        seq = 0;
      }

      const reading = turns.find((frame) => frame.id === frameId);
      if (currentAttempt && frameId && reading) {
        const chunks = await this.turns.read({ run: state.run, frame: reading, attemptId: currentAttempt }, seq);
        for (const entry of chunks) {
          seq = entry.seq;
          yield { id: `${frameId}:${currentAttempt}:${entry.seq}`, chunk: entry.chunk };
        }
      }

      const currentFrame = turns.find((frame) => attemptIdOf(frame) === currentAttempt);
      const turnOver = currentFrame !== undefined && currentFrame.status !== 'running';

      // A later turn started: continue with it. Checked before the run's
      // status, so a reader late to a finished run still gets every turn.
      const index = currentAttempt ? attemptIds.indexOf(currentAttempt) : -1;
      const next = attemptIds[index + 1];
      if (turnOver && next) {
        currentAttempt = next;
        frameId = turns.find((frame) => attemptIdOf(frame) === next)?.id ?? null;
        seq = 0;
        continue;
      }
      if (isTerminalRun(state.run.status)) return;

      const nudge = await watch.next(options.signal);
      // An attempt of this run other than the one being read is a new turn or a
      // new attempt; a child's chunks are not this reader's business.
      const moved = nudge.state || [...nudge.streams].some(([attemptId, at]) => at.runId === runId && attemptId !== currentAttempt);
      if (moved) state = null;
    }
  }
}

/** `<frame>:<attempt>:<seq>`; a `retry` in place of the seq is the start of that attempt. */
function parseLastEventId(value: string | null): { frameId: string | null; attemptId: string | null; seq: number } {
  const [frameId, attemptId, at] = value?.split(':') ?? [];
  if (!frameId || !attemptId) return { frameId: null, attemptId: null, seq: 0 };
  const seq = Number(at);
  return { frameId, attemptId, seq: Number.isFinite(seq) ? seq : 0 };
}

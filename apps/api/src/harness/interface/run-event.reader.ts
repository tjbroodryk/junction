import { Inject, Injectable } from '@nestjs/common';
import type { FrameSummary, Interrupt as WireInterrupt, RunEvent } from '@junction/shared/v1';
import { replayFloors, toolCallsIn, type ReplayTurn, type UiCursor } from './agent-ui-stream.js';
import type { Frame } from '../domain/frame.js';
import { isModelCall } from '../domain/orchestrator.js';
import type { Interrupt } from '../domain/interrupt.js';
import { attemptIdOf, type LlmStepOutput } from '../domain/llm.js';
import { isTerminalRun, type Run } from '../domain/run.js';
import { HARNESS_STORE, type HarnessStore } from '../application/ports.js';
import { RunSignals, type WatchNudge } from '../application/run-signals.js';
import { AttemptChunks } from '../application/attempt-chunks.js';
import { interruptToWire, runToWire } from './wire.js';

export interface FollowedEvent {
  /** Unique per change, so a client can tell a repeat from news. Not a resume point. */
  id: string;
  chunk: RunEvent;
}

/**
 * Where a follower picks up after something else has already delivered the
 * start of the run (a replay built from the rows).
 */
export interface FollowResume {
  /** Steps already delivered, with the last chunk seq of each: those continue after it. */
  delivered: Iterable<readonly [string, number]>;
  /** The root's frames with a later seq than this are new to the caller, and followed from their first chunk. */
  afterFrameSeq: number;
}

/**
 * Follows a run and everything under it, as `RunEvent`s.
 *
 * Read from the rows, not the bus: the bus is a nudge, and a follower that
 * trusted it would miss whatever happened during a reconnect. Each pass
 * loads the tree and says what is different from the last pass, so the first
 * pass is the snapshot and the rest are changes; a nudge that only says a
 * known turn streamed more reads that turn's log and nothing else. Model output is read from
 * the stream log for turns in progress; a turn that had finished before the
 * follower arrived is in the transcript, not replayed here.
 */
@Injectable()
export class RunEventReader {
  constructor(
    @Inject(HARNESS_STORE) private readonly store: HarnessStore,
    private readonly attemptChunks: AttemptChunks,
    private readonly signals: RunSignals,
  ) {}

  async *follow(rootId: string, options: { signal?: AbortSignal; resume?: FollowResume } = {}): AsyncGenerator<FollowedEvent> {
    // Watching before the first read, so a change between the read and the
    // wait is not lost.
    const watch = this.signals.watch(rootId);
    const seen = new Map<string, string>();
    const streaming = new Map<string, number>(options.resume?.delivered ?? []);
    const after = options.resume?.afterFrameSeq ?? null;
    // Which run and frame each model turn belongs to, as of the last pass over the rows.
    const turns = new Map<string, { run: Run; frame: Frame }>();
    let ready = false;
    let nudge: WatchNudge | null = null;
    try {
      for (;;) {
        if (options.signal?.aborted) return;
        // Chunks of turns already known need only the log. The tree is read
        // again when something else moved (a frame started or ended, the run
        // or an interrupt) or a turn appeared; nothing reads it on a timer.
        const moved = !nudge || nudge.state || [...nudge.streams.keys()].some((attemptId) => !turns.has(attemptId));
        if (!moved) {
          for (const attemptId of nudge?.streams.keys() ?? []) {
            const turn = turns.get(attemptId);
            if (turn) yield* this.chunks(turn.run, turn.frame, streaming, true);
          }
          nudge = await watch.next(options.signal);
          continue;
        }

        const root = await this.store.getRun(rootId);
        if (!root) return;
        // Only once there are some: a run nobody overrode sends nothing extra.
        if (root.approvals !== null || seen.has(`approvals:${root.id}`)) {
          yield* this.changed(seen, `approvals:${root.id}`, JSON.stringify(root.approvals), { type: 'approvals', runId: root.id, approvals: root.approvals });
        }

        for (const run of await this.tree(root)) {
          const state = await this.store.loadRunState(run.id);
          if (!state) continue;
          const wire = runToWire(state.run);
          yield* this.changed(seen, `run:${run.id}`, `${state.run.status}`, { type: 'run', run: wire });
          for (const frame of [...state.frames].sort((a, b) => a.seq - b.seq)) {
            yield* this.changed(seen, `frame:${frame.id}`, `${frame.status}:${frame.attempt}`, { type: 'frame', frame: frameSummaryOf(frame) });
            const attemptId = isModelCall(frame.kind) ? attemptIdOf(frame) : null;
            if (attemptId) turns.set(attemptId, { run, frame });
            // A turn the caller has not seen any of is followed from its start, finished or not.
            const unseen = after !== null && run.id === rootId && frame.seq > after;
            yield* this.chunks(run, frame, streaming, ready || unseen);
          }
          for (const interrupt of state.interrupts) {
            yield* this.changed(seen, `interrupt:${interrupt.id}`, versionOf(interrupt), { type: 'interrupt', interrupt: interruptToWire(interrupt) });
          }
        }
        if (!ready) {
          ready = true;
          yield { id: 'ready', chunk: { type: 'ready' } };
        }
        if (isTerminalRun(root.status)) {
          yield { id: `end:${root.id}`, chunk: { type: 'end', run: runToWire(root) } };
          return;
        }
        nudge = await watch.next(options.signal);
      }
    } finally {
      watch.close();
    }
  }

  /**
   * The run once it has finished, or as it stands after `timeoutMs`. A read
   * to start and one when it ends, and nothing for it parking, its steps,
   * interrupts or children: for a caller with nothing to resolve, whose tool
   * calls go to workers.
   */
  async untilEnded(runId: string, options: { timeoutMs: number; signal?: AbortSignal }): Promise<Run | null> {
    // Watching before the first read, so an end between the two is not missed.
    const watch = this.signals.watch(runId, { endOnly: true });
    const timeout = AbortSignal.timeout(options.timeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    try {
      for (;;) {
        const run = await this.store.getRun(runId);
        if (!run || isTerminalRun(run.status) || signal.aborted) return run;
        await watch.next(signal);
      }
    } finally {
      watch.close();
    }
  }

  /**
   * A run's model turns as stored, for rebuilding its message: each turn's
   * latest attempt and the chunks the caller is owed of it after `cursor`
   * (all of them without one), with the run's interrupts. Null for a run that
   * does not exist.
   */
  async replay(runId: string, cursor: UiCursor | null = null): Promise<{ turns: ReplayTurn[]; interrupts: WireInterrupt[] } | null> {
    const state = await this.store.loadRunState(runId);
    if (!state) return null;
    const frames = [...state.frames]
      .sort((a, b) => a.seq - b.seq)
      .flatMap((frame) => {
        const attemptId = isModelCall(frame.kind) ? attemptIdOf(frame) : null;
        return attemptId ? [{ frame, attemptId }] : [];
      });
    const floors = replayFloors(
      frames.map(({ frame, attemptId }) => ({ frameId: frame.id, attemptId })),
      cursor,
    );
    // Before the chunks, so a chunk written in between only raises the last seq.
    const lastSeqs = await this.attemptChunks.lastSeqs(frames.map(({ frame, attemptId }) => ({ run: state.run, frame, attemptId })));
    const turns: ReplayTurn[] = [];
    for (const [index, { frame, attemptId }] of frames.entries()) {
      const floor = floors[index];
      const chunks = floor === null || floor === undefined ? [] : await this.attemptChunks.read({ run: state.run, frame, attemptId }, floor);
      const output = frame.output as LlmStepOutput | null;
      // A finished turn's calls are on its output; one still running has no
      // answers yet to put in order, so what it has streamed will do.
      const toolCallIds = output?.attemptId === attemptId ? output.toolCalls.map((call) => call.toolCallId) : toolCallsIn(chunks);
      const lastSeq = Math.max(lastSeqs.get(attemptId) ?? 0, chunks.at(-1)?.seq ?? 0);
      turns.push({ frameId: frame.id, frameSeq: frame.seq, attemptId, attempt: frame.attempt, running: frame.status === 'running', lastSeq, toolCallIds, chunks });
    }
    return { turns, interrupts: state.interrupts.map(interruptToWire) };
  }

  /** The root and every run under it, parents before children. */
  private async tree(root: Run): Promise<Run[]> {
    const runs: Run[] = [root];
    for (let index = 0; index < runs.length; index += 1) {
      const run = runs[index];
      if (run) runs.push(...(await this.store.listChildRuns(run.id)).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime()));
    }
    return runs;
  }

  private *changed(seen: Map<string, string>, key: string, version: string, event: RunEvent): Generator<FollowedEvent> {
    if (seen.get(key) === version) return;
    seen.set(key, version);
    yield { id: `${key}:${version}`, chunk: event };
  }

  /**
   * A model turn's chunks while it streams. A turn already finished when the
   * follower first saw it is skipped: its words are in the transcript. One
   * that starts or is running after that is followed from its first chunk.
   */
  private async *chunks(run: Run, frame: Frame, streaming: Map<string, number>, ready: boolean): AsyncGenerator<FollowedEvent> {
    if (!isModelCall(frame.kind)) return;
    const attemptId = attemptIdOf(frame);
    if (!attemptId) return;
    if (!streaming.has(attemptId)) {
      if (frame.status !== 'running' && !ready) {
        streaming.set(attemptId, Number.POSITIVE_INFINITY);
        return;
      }
      streaming.set(attemptId, 0);
    }
    const after = streaming.get(attemptId) ?? 0;
    if (!Number.isFinite(after)) return;
    for (const entry of await this.attemptChunks.read({ run, frame, attemptId }, after)) {
      streaming.set(attemptId, entry.seq);
      yield {
        id: `chunk:${attemptId}:${entry.seq}`,
        chunk: {
          type: 'chunk',
          runId: run.id,
          frameId: frame.id,
          attempt: frame.attempt,
          attemptId,
          seq: entry.seq,
          chunk: entry.chunk as unknown as Record<string, unknown>,
        },
      };
    }
  }
}

function frameSummaryOf(frame: Frame): FrameSummary {
  return { id: frame.id, runId: frame.runId, key: frame.key, kind: frame.kind, status: frame.status, attempt: frame.attempt, error: frame.error };
}

/** What about an interrupt is news: its status, and while open, whether it is out with the caller yet. */
function versionOf(interrupt: Interrupt): string {
  const { awaitingApproval, awaitingRetry, attempt } = interrupt.payload;
  return `${interrupt.status}:${String(awaitingApproval ?? '')}:${String(awaitingRetry ?? '')}:${String(attempt ?? '')}`;
}

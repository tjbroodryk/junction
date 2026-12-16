import type { Interrupt as WireInterrupt, RunEvent } from '@junction/shared/v1';
import type { UIMessageChunk } from 'ai';
import type { LoggedChunk } from '../application/stream-log.js';
import type { FollowedEvent } from './run-event.reader.js';

/**
 * A whole agent run as one AI SDK assistant message: what `streamText`'s
 * `toUIMessageStream()` produces for a multi-step call, so `useChat` and the
 * AI SDK's agent helpers read it as their own.
 *
 * Junction keeps each turn as its own message; here a turn is a step. The
 * model's chunks pass through, less each turn's own start and finish; a
 * tool's result, when it comes, is `tool-output-*` inside the step that
 * called it; an approval is `tool-approval-request`, handled by resolving
 * the interrupt it names. Only the run itself is shown: a sub-agent is a
 * tool call here, and its answer that tool's output.
 *
 * Event ids are positions. A step's events are `<frame>:<step>:<what>`,
 * where `<step>` is the attempt and `<what>` a chunk's seq, `start`,
 * `finish`, `out:<call>`, `approval:<interrupt>` or `retry`; the message's
 * own are `<run>:<what>`. A stream resumed after one of them (`resumeAfter`)
 * sends what the caller cannot have had.
 */
export type UiEvent = { id: string; chunk: UIMessageChunk };

export interface AgentUiOptions {
  until?: 'waiting' | 'end';
}

/** A turn of the run, as a replay reads it from the rows: the attempt that counts, and what it has streamed. */
export interface ReplayTurn {
  frameId: string;
  frameSeq: number;
  attemptId: string;
  attempt: number;
  running: boolean;
  /** The last chunk streamed, whether or not it is in `chunks`. */
  lastSeq: number;
  /** The tool calls the turn made, in order. */
  toolCallIds: string[];
  /** What the caller is owed of the log: every chunk after its `replayFloors` entry, or none. */
  chunks: LoggedChunk[];
}

/** Where the caller already is: from a `Last-Event-ID`. */
/** Where a reconnecting caller got to: within a model turn's attempt, or only as far as a message. */
export type UiCursor = { kind: 'step'; frameId: string; attemptId: string; at: string } | { kind: 'message'; message: string };

/**
 * For each turn, the seq after which `replayedUiStream` will send its chunks,
 * or null for none of them: so a reconnect reads only what the caller lacks
 * rather than every turn from the start. Mirrors the cursor handling there.
 */
export function replayFloors(turns: readonly { frameId: string; attemptId: string }[], cursor: UiCursor | null): (number | null)[] {
  const step = cursor?.kind === 'step' ? cursor : null;
  const at = step ? turns.findIndex((turn) => turn.frameId === step.frameId) : -1;
  return turns.map((turn, index) => {
    if (index < at) return null;
    if (index > at || !step || step.attemptId !== turn.attemptId) return 0;
    if (/^\d+$/.test(step.at)) return Number(step.at);
    return step.at === 'start' ? 0 : null;
  });
}

export function parseCursor(id: string | null | undefined): UiCursor | null {
  if (!id) return null;
  const parts = id.split(':');
  if (parts.length === 2) return { kind: 'message', message: parts[1] ?? '' };
  if (parts.length < 3) return null;
  const [frameId = '', attemptId = '', ...at] = parts;
  return { kind: 'step', frameId, attemptId, at: at.join(':') };
}

/**
 * The state of one message being written, carried from a replay into live
 * following so the two read as one stream.
 */
class Message {
  private frame: string | null = null;
  private step: string | null = null;
  private status: string | null = null;
  private readonly sent = new Set<string>();
  private readonly owed = new Map<string, boolean>();

  constructor(
    readonly runId: string,
    private readonly options: AgentUiOptions,
  ) {}

  /** The step the message is in, as the live phase should continue it. */
  get current(): { frameId: string; attemptId: string } | null {
    return this.frame && this.step ? { frameId: this.frame, attemptId: this.step } : null;
  }

  start(): UiEvent {
    // The same id on every request for a run, so a client posting results
    // and reading on gets the rest of the message it already has.
    return { id: `${this.runId}:start`, chunk: { type: 'start', messageId: `msg_${this.runId.slice(4)}` } };
  }

  /** Into a step without saying so: the caller already has its start. */
  enter(frameId: string, attemptId: string): void {
    this.frame = frameId;
    this.step = attemptId;
  }

  *stepTo(frameId: string, attemptId: string): Generator<UiEvent> {
    yield* this.closeStep();
    this.enter(frameId, attemptId);
    yield { id: this.at('start'), chunk: { type: 'start-step' } };
  }

  *closeStep(): Generator<UiEvent> {
    if (this.step) yield { id: this.at('finish'), chunk: { type: 'finish-step' } };
  }

  /**
   * A frame's attempt was replaced mid-stream. What the caller has of it
   * stays in its own step, marked so a client can drop it; the new attempt
   * starts a step of its own, so its parts never merge with the old ones.
   */
  *retried(frameId: string, abandonedAttemptId: string, attemptId: string, attempt: number): Generator<UiEvent> {
    this.enter(frameId, abandonedAttemptId);
    yield {
      id: this.at('retry'),
      chunk: { type: 'data-junction-retry', data: { frameId, abandonedAttemptId, attemptId, attempt } } as UIMessageChunk,
    };
    yield* this.stepTo(frameId, attemptId);
  }

  chunk(seq: number, chunk: UIMessageChunk): UiEvent | null {
    if (chunk.type === 'start' || chunk.type === 'finish' || chunk.type === 'start-step' || chunk.type === 'finish-step') return null;
    return { id: this.at(String(seq)), chunk };
  }

  /** A tool call's result, or an approval asked for. Each once per stream. */
  output(interrupt: WireInterrupt): UiEvent | null {
    const chunk = toolOutput(interrupt, this.sent);
    if (!chunk) return null;
    const what = chunk.type === 'tool-approval-request' ? `approval:${interrupt.id}` : `out:${String(interrupt.payload.toolCallId)}`;
    return { id: this.at(what), chunk };
  }

  /** Marks a result as already with the caller, so it is not sent again. */
  delivered(interrupt: WireInterrupt): void {
    toolOutput(interrupt, this.sent);
  }

  observe(event: RunEvent): void {
    if (event.type === 'run' && event.run.id === this.runId) this.status = event.run.status;
    if (event.type === 'interrupt' && event.interrupt.runId === this.runId) this.owed.set(event.interrupt.id, owedByCaller(event.interrupt));
  }

  /** Parked on the caller: the message so far is theirs to act on, as `streamText` stops at a client-side tool call. */
  get parked(): boolean {
    return this.options.until !== 'end' && this.status === 'waiting' && [...this.owed.values()].some(Boolean);
  }

  *park(): Generator<UiEvent> {
    yield* this.closeStep();
    yield { id: `${this.runId}:parked`, chunk: { type: 'finish', finishReason: 'tool-calls' } };
  }

  *end(run: Extract<RunEvent, { type: 'end' }>['run']): Generator<UiEvent> {
    yield* this.closeStep();
    // Stopped, not broken: the AI SDK's own word for it, so a client shows what came as kept.
    if (run.status === 'cancelled') {
      yield { id: `${this.runId}:abort`, chunk: { type: 'abort' } };
      yield { id: `${this.runId}:finish`, chunk: { type: 'finish', finishReason: 'other' } };
      return;
    }
    if (run.status !== 'completed') {
      yield { id: `${this.runId}:error`, chunk: { type: 'error', errorText: run.error?.message ?? `The run was ${run.status}.` } };
    }
    yield { id: `${this.runId}:finish`, chunk: { type: 'finish', finishReason: run.status === 'completed' ? 'stop' : 'error' } };
  }

  private at(what: string): string {
    return this.frame && this.step ? `${this.frame}:${this.step}:${what}` : `${this.runId}:${what}`;
  }
}

/** The run followed live: its message from where the events start. */
export async function* agentUiStream(events: AsyncIterable<FollowedEvent>, runId: string, options: AgentUiOptions = {}): AsyncGenerator<UiEvent> {
  const message = new Message(runId, options);
  yield message.start();
  yield* follow(message, events);
}

/**
 * The run's message rebuilt from its first turn, then followed live: what a
 * client reconnecting gets. `turns` and `interrupts` are the run as stored;
 * `live` follows on from where they end (see `FollowResume`).
 *
 * With no cursor this is the whole message, which is what the AI SDK wants:
 * on resume it builds the message afresh from the stream and replaces the
 * one it has. With a cursor it is what comes after it, for a client keeping
 * what it had.
 *
 * Only each turn's latest attempt is replayed, so a reply cut off by a
 * pod going away is not there to be duplicated. A tool call already
 * resolved is replayed as `providerExecuted`, which is the one thing that
 * stops `useChat` running its `onToolCall` again for a call it handled
 * before the reconnect.
 */
export async function* replayedUiStream(
  runId: string,
  turns: readonly ReplayTurn[],
  interrupts: readonly WireInterrupt[],
  cursor: UiCursor | null,
  live: (resume: { delivered: [string, number][]; afterFrameSeq: number }) => AsyncIterable<FollowedEvent>,
  options: AgentUiOptions = {},
): AsyncGenerator<UiEvent> {
  const message = new Message(runId, options);
  yield message.start();

  const own = interrupts.filter((interrupt) => interrupt.runId === runId);
  for (const interrupt of own) message.observe({ type: 'interrupt', interrupt });
  const resolved = new Set(
    own.filter((interrupt) => (interrupt.kind === 'tool_call' || interrupt.kind === 'sub_run') && interrupt.status !== 'open').map((interrupt) => String(interrupt.payload.toolCallId)),
  );
  const step = cursor?.kind === 'step' ? cursor : null;
  const at = step ? turns.findIndex((turn) => turn.frameId === step.frameId) : -1;
  const delivered: [string, number][] = [];

  for (const [index, turn] of turns.entries()) {
    const calls = turn.toolCallIds;
    const outputs = own.filter((interrupt) => calls.includes(String(interrupt.payload.toolCallId))).sort((a, b) => calls.indexOf(String(a.payload.toolCallId)) - calls.indexOf(String(b.payload.toolCallId)));
    delivered.push([turn.attemptId, turn.lastSeq]);

    // Before the cursor: the caller has all of it.
    if (index < at) {
      message.enter(turn.frameId, turn.attemptId);
      for (const interrupt of outputs) message.delivered(interrupt);
      continue;
    }

    let after = -1;
    if (index === at && step) {
      if (step.attemptId !== turn.attemptId) {
        // The caller holds part of an attempt since replaced.
        yield* message.retried(turn.frameId, step.attemptId, turn.attemptId, turn.attempt);
      } else if (step.at === 'finish') {
        message.enter(turn.frameId, turn.attemptId);
        for (const interrupt of outputs) message.delivered(interrupt);
        continue;
      } else {
        message.enter(turn.frameId, turn.attemptId);
        // A chunk's seq: what follows it. `start`: everything. A result: every chunk, and the results again, since they are idempotent.
        after = /^\d+$/.test(step.at) ? Number(step.at) : step.at === 'start' ? 0 : Number.POSITIVE_INFINITY;
      }
    } else {
      yield* message.stepTo(turn.frameId, turn.attemptId);
    }

    for (const { seq, chunk } of turn.chunks) {
      if (seq <= after) continue;
      const replayed = chunk.type === 'tool-input-available' && resolved.has(chunk.toolCallId) ? { ...chunk, providerExecuted: true } : chunk;
      const event = message.chunk(seq, replayed);
      if (event) yield event;
    }
    for (const interrupt of outputs) {
      const event = message.output(interrupt);
      if (event) yield event;
    }
  }

  // What the caller has of an attempt that is not in the rows any more is not followed again.
  if (step && !delivered.some(([attemptId]) => attemptId === step.attemptId)) delivered.push([step.attemptId, Number.POSITIVE_INFINITY]);
  const afterFrameSeq = turns.at(-1)?.frameSeq ?? -1;
  yield* follow(message, live({ delivered, afterFrameSeq }));
}

/** Live events into the message, until the run waits on the caller or ends. */
async function* follow(message: Message, events: AsyncIterable<FollowedEvent>): AsyncGenerator<UiEvent> {
  for await (const { chunk: event } of events) {
    message.observe(event);
    if (message.parked && event.type !== 'chunk') {
      const output = event.type === 'interrupt' && event.interrupt.runId === message.runId ? message.output(event.interrupt) : null;
      if (output) yield output;
      yield* message.park();
      return;
    }
    if (event.type === 'chunk' && event.runId === message.runId) {
      const current = message.current;
      if (current?.attemptId !== event.attemptId) {
        if (current?.frameId === event.frameId) yield* message.retried(event.frameId, current.attemptId, event.attemptId, event.attempt);
        else yield* message.stepTo(event.frameId, event.attemptId);
      }
      const out = message.chunk(event.seq, event.chunk as UIMessageChunk);
      if (out) yield out;
      continue;
    }
    if (event.type === 'interrupt' && event.interrupt.runId === message.runId) {
      const output = message.output(event.interrupt);
      if (output) yield output;
      continue;
    }
    if (event.type === 'end') {
      yield* message.end(event.run);
      return;
    }
  }
}

/** The tool calls in a turn's chunks, in the order it made them. */
export function toolCallsIn(chunks: readonly { chunk: UIMessageChunk }[]): string[] {
  const calls: string[] = [];
  for (const { chunk } of chunks) {
    if ((chunk.type === 'tool-input-start' || chunk.type === 'tool-input-available') && !calls.includes(chunk.toolCallId)) calls.push(chunk.toolCallId);
  }
  return calls;
}

/** A tool call's result, or an approval asked for, as the chunk the AI SDK knows it by. Each once. */
function toolOutput(interrupt: WireInterrupt, sent: Set<string>): UIMessageChunk | null {
  const toolCallId = typeof interrupt.payload.toolCallId === 'string' ? interrupt.payload.toolCallId : null;
  if (!toolCallId) return null;

  if (interrupt.kind === 'approval') {
    const key = `approval:${interrupt.id}`;
    if (interrupt.status !== 'open' || sent.has(key)) return null;
    sent.add(key);
    return { type: 'tool-approval-request', approvalId: interrupt.id, toolCallId };
  }
  if ((interrupt.kind !== 'tool_call' && interrupt.kind !== 'sub_run') || interrupt.status === 'open' || sent.has(toolCallId)) return null;
  sent.add(toolCallId);

  const resolution = interrupt.resolution ?? {};
  if (interrupt.status !== 'resolved') return { type: 'tool-output-error', toolCallId, errorText: `The call was ${interrupt.status}.` };
  if (interrupt.kind === 'sub_run') {
    if (resolution.status !== 'completed') {
      return { type: 'tool-output-error', toolCallId, errorText: String((resolution.error as { message?: string } | null)?.message ?? `The sub-agent ${String(resolution.status)}.`) };
    }
    return { type: 'tool-output-available', toolCallId, output: answerOf(resolution.output) };
  }
  if (resolution.outcome === 'denied') return { type: 'tool-output-denied', toolCallId };
  if (resolution.outcome === 'error') return { type: 'tool-output-error', toolCallId, errorText: String(resolution.errorText ?? 'The tool failed.') };
  return { type: 'tool-output-available', toolCallId, output: resolution.output ?? null };
}

/** Open and waiting on the caller: a tool call handed out, an approval, a question for a person. */
export function owedByCaller(interrupt: WireInterrupt): boolean {
  if (interrupt.status !== 'open') return false;
  if (interrupt.kind === 'approval' || interrupt.kind === 'human_input') return true;
  return interrupt.kind === 'tool_call' && interrupt.payload.awaitingApproval !== true && interrupt.payload.awaitingRetry !== true;
}

/** A sub-agent's answer: its structured output, else its final text. */
function answerOf(output: unknown): unknown {
  if (output && typeof output === 'object' && !Array.isArray(output)) {
    const record = output as { structured?: unknown; text?: unknown };
    if ('structured' in record) return record.structured;
    if (typeof record.text === 'string') return record.text;
  }
  return output ?? null;
}

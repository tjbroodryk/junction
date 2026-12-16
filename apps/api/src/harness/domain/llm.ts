import type { ModelUsage } from '../application/ports.js';
import type { Frame } from './frame.js';

/** A tool call a model asked for, in emission order. */
export interface RequestedToolCall {
  toolCallId: string;
  toolName: string;
  input: unknown;
}

/**
 * What an `agent.llm` frame records. Small on purpose: the message itself lives in
 * the transcript and is referenced by id, because a frame output is read on
 * every plan and a transcript message is read once.
 */
export interface LlmStepOutput {
  attemptId: string;
  messageId: string;
  /** Position in the conversation, when one was written to. */
  position: number | null;
  modelId: string;
  finishReason: 'stop' | 'length' | 'content-filter' | 'tool-calls' | 'error' | 'other';
  text: string;
  toolCalls: RequestedToolCall[];
  /** Parsed and validated against `outputSchema`, when one was asked for and the text parsed. */
  structured?: unknown;
  usage: ModelUsage;
  cached: boolean;
  /** Set when the routing plugin chose another model than the turn asked for. */
  route?: RouteDecision;
  /** What the turn was sent beside the transcript, as a digest: the content is the caller's, never recorded. */
  context?: TurnContextRecord;
}

/** A turn's context, recorded: how much, from where, and which of a callback's tools the model called. */
export interface TurnContextRecord {
  source: 'definition' | 'callback' | 'both' | 'skipped';
  messages: number;
  tokens: number;
  /** Of the block's content, so two attempts can be compared. */
  hash: string;
  /** How long the endpoint took, when one was asked. */
  ms?: number;
  /** The callback's tools the model called, for `dispatch` to hand out: recorded before they are acted on. */
  tools?: import('@junction/shared/v1').DirectToolDefinition[];
}

/** The attempt a model frame is on: its output's once finished, its checkpoint's while it streams. */
export function attemptIdOf(frame: Pick<Frame, 'output' | 'checkpoint'>): string | null {
  const output = frame.output as LlmStepOutput | null;
  if (output?.attemptId) return output.attemptId;
  return (frame.checkpoint as { attemptId?: string } | null)?.attemptId ?? null;
}

/** How a stream's `finish` went: its value, or what it was rejected with. */
export type StreamEnd<T> = { kind: 'done'; value: T } | { kind: 'failed'; error: unknown };

/**
 * A stream's `finish`, settled as soon as the stream starts, so its
 * rejection is not reported as unhandled while the chunks are read. The
 * caller rethrows a `failed` once it awaits it.
 */
export function streamEnd<T>(finish: Promise<T>): Promise<StreamEnd<T>> {
  return finish.then(
    (value): StreamEnd<T> => ({ kind: 'done', value }),
    (error: unknown): StreamEnd<T> => ({ kind: 'failed', error }),
  );
}

/** What the routing plugin decided for a turn, and why. Recorded once and reused by every attempt. */
export interface RouteDecision {
  from: string;
  to: string;
  /** `rule:<n>`, `classifier`, or `classifier:unsure` when it kept the asked-for model. */
  reason: string;
  confidence?: number;
}

/** What `agent.llm` and `agent.extract` steps take. */
export interface LlmStepInput {
  /** Read the transcript from here and write the assistant message back. */
  conversationId?: string;
  /** Used instead of the transcript when there is no conversation. */
  messages?: import('@junction/shared/v1').UIMessage[];
  /** Sent beside what the transcript holds, never stored: spliced in by `spliceContext`. */
  context?: import('@junction/shared/v1').TurnContext;
  system?: string;
  model: string;
  /** The plugins the run opted into that act on a model call: routing, fallback, context and cache. */
  plugins?: import('@junction/shared/v1').ResolvedPlugin[];
  tools: { name: string; description?: string; inputSchema: Record<string, unknown> }[];
  settings?: {
    maxOutputTokens?: number;
    temperature?: number;
    topP?: number;
    providerOptions?: Record<string, Record<string, unknown>>;
  };
  outputSchema?: Record<string, unknown>;
  /** Marks the stored assistant message as not for display. */
  hidden?: boolean;
}

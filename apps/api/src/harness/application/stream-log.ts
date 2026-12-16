import type { UIMessageChunk } from 'ai';

/** One chunk as the log keeps it: its place in the attempt's stream, and the chunk. */
export interface LoggedChunk {
  seq: number;
  chunk: UIMessageChunk;
}

/**
 * The append-only log of UI message chunks a frame attempt produced.
 *
 * What an SSE reader replays, so a client that reconnects at chunk 214 gets
 * everything after 214 once. Keyed by the attempt id: a retry starts a new
 * attempt under the same frame and the reader follows the frame.
 */
export interface StreamLog {
  append(attemptId: string, runId: string, chunks: LoggedChunk[]): Promise<void>;
  /** Null when the attempt has no log: nothing written yet, or pruned. `AttemptChunks` tells which. */
  read(attemptId: string, afterSeq: number): Promise<LoggedChunk[] | null>;
  /** The last seq written for each attempt that has any, without reading the chunks. */
  lastSeqs(attemptIds: string[]): Promise<Map<string, number>>;
  /**
   * Forgets up to `limit` attempts last written before `before` whose run has
   * finished; their words are in the transcript. A run still going keeps its
   * log however old, since a chat reconnect rebuilds its message from it.
   */
  prune(before: Date, limit: number): Promise<number>;
}

export const STREAM_LOG = Symbol('StreamLog');

/** How long a finished run's chunks are kept for a late reader. `JUNCTION_STREAM_RETENTION_MS`. */
export const STREAM_LOG_RETENTION_MS = Symbol('StreamLogRetentionMs');
export const DEFAULT_STREAM_LOG_RETENTION_MS = 24 * 60 * 60_000;

import type { FrameStatus } from '@junction/shared/v1';

export type { FrameStatus };

/** Why something failed, as the classifier's closed vocabulary. */
export interface RunError {
  kind: string;
  message: string;
  terminal: boolean;
}

export interface Frame {
  id: string;
  runId: string;
  tenantId: string;
  seq: number;
  key: string;
  kind: string;
  status: FrameStatus;
  attempt: number;
  input: unknown;
  output: unknown;
  error: RunError | null;
  /**
   * What a step wrote down before its irreversible work. The next attempt
   * reads it to tell "the provider finished and we crashed before recording
   * it" from "we never got that far".
   */
  checkpoint: Record<string, unknown> | null;
  nextAttemptAt: Date | null;
  leaseUntil: Date | null;
  /** The pod running this attempt; null on a frame nothing is executing. */
  leasedBy: string | null;
  startedAt: Date;
  endedAt: Date | null;
}

/**
 * A frame as planning sees it. The advance loop reloads every frame of the
 * run on each iteration, so it leaves out what only the step itself reads:
 * its input (a plan recomputes it) and its checkpoint (the executor gets
 * the whole frame from `openFrame`).
 */
export type PlannedFrame = Omit<Frame, 'input' | 'checkpoint'>;

/**
 * Who may write to a frame: the attempt as it was opened and the pod that
 * opened it. A write carrying a fence lands only while both still match and
 * the frame is running, so once another pod has reclaimed the frame the
 * first one's late result, checkpoint or heartbeat changes nothing.
 */
export interface FrameFence {
  attempt: number;
  leasedBy: string | null;
}

export function fenceOf(frame: Pick<Frame, 'attempt' | 'leasedBy'>): FrameFence {
  return { attempt: frame.attempt, leasedBy: frame.leasedBy };
}

export const TERMINAL_FRAME_STATUSES: readonly FrameStatus[] = ['completed', 'failed', 'cancelled'];

export function isTerminalFrame(status: FrameStatus): boolean {
  return TERMINAL_FRAME_STATUSES.includes(status);
}

/** What `openFrame` takes. The key is the identity; everything else describes the attempt. */
export interface OpenFrame {
  runId: string;
  tenantId: string;
  key: string;
  kind: string;
  input: unknown;
  leaseMs: number;
  /** The pod that will run the attempt. Left out by callers that only record. */
  leasedBy?: string | null;
}

export interface FinishFrame {
  status: FrameStatus;
  output?: unknown;
  error?: RunError | null;
  nextAttemptAt?: Date | null;
  checkpoint?: Record<string, unknown> | null;
}

/**
 * Frame keys, in one place so an orchestrator and the executor it drives cannot
 * disagree about a step's identity.
 */
export const FrameKeys = {
  turn: (n: number) => `turn:${n}`,
  dispatch: (n: number) => `turn:${n}:dispatch`,
  extract: (n: number) => `turn:${n}:extract`,
  compact: (n: number) => `turn:${n}:compact`,
  /** Messages sent to the conversation, put into it before turn `n`. */
  deliver: (n: number) => `turn:${n}:deliver`,
  /** The routing plugin's choice of model for turn `n`. */
  route: (n: number) => `turn:${n}:route`,
  /** A compaction a caller asked for. */
  compactNow: () => 'compact',
  toolRun: () => 'tool',
  /** A run's own claims, held for its life. The partial index on `frame` names it too. */
  admit: () => 'run:admit',
  /** A workflow node, by its path through the definition. */
  node: (path: string) => `node:${path}`,
  /** One retry of a tool call, by the call's interrupt key and the attempt it hands out. */
  retry: (interruptKey: string, attempt: number | string) => `retry:${interruptKey}#${attempt}`,
  /** An approved call claiming its resources, by the interrupt it hands out or starts: its `tool_call` or `sub_run`. */
  approved: (interruptKey: string) => `approved:${interruptKey}`,
};

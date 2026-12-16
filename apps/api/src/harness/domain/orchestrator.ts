import type { RetryPolicy } from '@junction/shared/v1';
import type { Frame, PlannedFrame, RunError } from './frame.js';
import type { Interrupt } from './interrupt.js';
import type { ResourceClaim, Usage } from './resources.js';
import type { Run } from './run.js';

/**
 * Everything an orchestrator may look at. Loaded in one read per iteration of the
 * harness loop, and the orchestrator gets nothing else — no clock it did not ask
 * for, no repository — so the next step is a function of recorded state.
 */
export interface RunState {
  run: Run;
  /** In `seq` order, without what only a step reads. */
  frames: PlannedFrame[];
  /** Open and resolved, for this run only. */
  interrupts: Interrupt[];
  now: Date;
}

/**
 * Every step kind, `<owner>.<step>`: the process kind whose work it is, or
 * `run` for what any run does. Stored as `frame.kind` and used as the `step`
 * metric label.
 */
export const StepKinds = {
  admit: 'run.admit',
  llm: 'agent.llm',
  extract: 'agent.extract',
  route: 'agent.route',
  compact: 'agent.compact',
  /** Puts messages sent to the conversation into it before a turn. */
  deliver: 'agent.deliver',
  /** Hands the tool calls of a turn, or a tool run's one call, out. */
  dispatch: 'tool.dispatch',
  toolRetry: 'tool.retry',
  /** Claims an approved call's resources, then hands it out or starts its child. */
  toolApproved: 'tool.approved',
  /** A workflow node, by its type. */
  node: (type: string) => `workflow.${type}`,
  /** A node whose arguments failed to evaluate. */
  expressionError: 'workflow.expression_error',
  /** A repeat iteration's start: claims the node's resources and waits out its interval. */
  repeatStart: 'workflow.repeat_start',
  /** Records whether a repeat's `until` held after an iteration. */
  repeatUntil: 'workflow.repeat_until',
} as const;

/** Whether a frame is a model call whose chunks the stream log keeps. */
export function isModelCall(kind: string): boolean {
  return kind === StepKinds.llm || kind === StepKinds.extract;
}

/**
 * One step the harness should execute. The key is its identity; `kind`
 * selects the executor; `input` is what the executor sees and what the frame
 * records.
 */
export interface Step {
  key: string;
  kind: string;
  input: unknown;
  retry?: RetryPolicy;
  /** Claims the orchestrator adds to the executor's own: a workflow node's declared `resources`. */
  claims?: ResourceClaim[];
}

/** What an orchestrator says the run should do next. */
export type Plan =
  | { type: 'execute'; steps: Step[] }
  | { type: 'complete'; output: unknown }
  | { type: 'fail'; error: RunError }
  /** Nothing to do until an interrupt resolves or a timer fires. */
  | { type: 'wait' };

/**
 * What decides which step a run executes next. One per process kind, named
 * after it: the agent orchestrator asks the model, whose tool calls are the
 * next steps; the workflow orchestrator walks its graph.
 *
 * Given what has been recorded, say what happens next. No orchestrator
 * executes anything, which is what lets the same loop run them all and what
 * lets a plan be recomputed on any pod after any failure and land on the same
 * step — because the only input is the state, and the state is the same.
 */
export interface Orchestrator {
  plan(state: RunState): Plan | Promise<Plan>;
}

/** What an executor hands back. Interrupts it opened are already written. */
export interface StepOutcome {
  output: unknown;
  /** Counted toward `turnsCompleted`. */
  turn?: boolean;
  /** What the step used, by meter, settled against its claims. */
  usage?: Usage;
  /**
   * The reservation outlives the step: it was handed to the interrupts the
   * step opened (a tool call, a child run) and is settled when the last of
   * them closes.
   */
  held?: boolean;
}

export interface StepContext {
  run: Run;
  frame: Frame;
  signal: AbortSignal;
  now: () => Date;
  /**
   * Extends the frame lease; call it from anything long-running, as often as
   * is convenient. It renews only when the last renewal is a sixth of the
   * lease old, so a lost lease may go unnoticed here for that long; the step's
   * `signal` aborts once the harness's own heartbeat finds it lost, and every
   * write the step makes is fenced regardless.
   */
  heartbeat(): Promise<void>;
  /** Writes `frame.checkpoint`, before the irreversible part of a step. */
  checkpoint(data: Record<string, unknown>): Promise<void>;
  /** What the gate granted this attempt, for a step that hands it on. Null when it claimed nothing. */
  reservation: Reservation | null;
  /** What `claims` read for this call, to be read once. */
  scratch?: StepScratch;
}

/**
 * Handed to `claims` and then `execute` within one call of a step, so what
 * both read is read once. Never outlives the call: a step admission parks
 * gets a fresh one when it runs, since what it read may have changed.
 */
export type StepScratch = Map<string, unknown>;

export interface Reservation {
  id: string;
  claims: ResourceClaim[];
}

export interface StepExecutor {
  readonly kind: string;
  /**
   * What this attempt needs before it runs. A pure function of the step, the
   * run and the frame, so an attempt planned again asks for the same thing.
   */
  claims?(step: Step, context: { run: Run; frame: Frame; scratch?: StepScratch }): Promise<ResourceClaim[]>;
  /**
   * True when what the step does goes to a worker on a tool queue: the out
   * clock is then applied as the worker is handed it, not as the step runs.
   */
  handsOut?(step: Step, context: { run: Run }): boolean;
  execute(step: Step, context: StepContext): Promise<StepOutcome>;
}

/** Find the frame for a key, if any attempt has been recorded. */
export function frameFor(state: RunState, key: string): PlannedFrame | undefined {
  return state.frames.find((frame) => frame.key === key);
}

export function interruptsFor(state: RunState, frameId: string): Interrupt[] {
  return state.interrupts.filter((interrupt) => interrupt.frameId === frameId);
}

/**
 * The standard answer when a frame exists: run it again if it is waiting for
 * a retry, otherwise it is somebody else's turn.
 */
export function needsAttempt(frame: PlannedFrame | undefined, state: Pick<RunState, 'now' | 'interrupts'>): boolean {
  if (!frame) return true;
  if (frame.status === 'retry_wait') {
    return frame.nextAttemptAt === null || frame.nextAttemptAt.getTime() <= state.now.getTime();
  }
  // Waiting for capacity: ready once its `resource` interrupt, if it queued,
  // has resolved, and the time it was booked, if it has one, has come.
  if (frame.status === 'resource_wait') {
    if (state.interrupts.some((interrupt) => interrupt.frameId === frame.id && interrupt.status === 'open')) return false;
    return frame.nextAttemptAt === null || frame.nextAttemptAt.getTime() <= state.now.getTime();
  }
  // A running frame with an expired lease belongs to a pod that died; the
  // sweeper turns it into `retry_wait`, so here it is simply not ours yet.
  return false;
}

export function failed(kind: string, message: string): Plan {
  return { type: 'fail', error: { kind, message, terminal: true } };
}

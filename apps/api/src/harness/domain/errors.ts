/**
 * Errors the harness raises with their classification already decided.
 *
 * Most failures reach the classifier as whatever a provider or a socket
 * threw, and it infers. These are the ones where the thrower knows better:
 * a stalled stream is retryable however it surfaces, a model that cannot run
 * the configured output shape is terminal however politely the provider put
 * it. `classify` checks for this class first and takes the answer as given.
 */
export class HarnessError extends Error {
  constructor(
    readonly kind: string,
    message: string,
    readonly terminal: boolean,
    readonly retryAfterMs?: number,
    options?: { cause?: unknown },
  ) {
    super(message);
    this.name = 'HarnessError';
    if (options?.cause !== undefined) this.cause = options.cause;
  }

  static retryable(kind: string, message: string, options?: { cause?: unknown; retryAfterMs?: number }): HarnessError {
    return new HarnessError(kind, message, false, options?.retryAfterMs, options);
  }

  static terminal(kind: string, message: string, options?: { cause?: unknown }): HarnessError {
    return new HarnessError(kind, message, true, undefined, options);
  }
}

/** A run was cancelled while a step was in flight. Never retried. */
export class StepCancelled extends Error {
  constructor(readonly reason: string) {
    super(`cancelled: ${reason}`);
    this.name = 'StepCancelled';
  }
}

/**
 * This pod no longer owns the step: another has reclaimed the frame, or
 * this one lost the run's lease. Whatever it was doing is abandoned without
 * a write, since the fence would refuse it anyway.
 */
export class FencedOut extends Error {
  constructor(readonly what: string) {
    super(`fenced out: ${what}`);
    this.name = 'FencedOut';
  }
}

/**
 * This pod is giving the step up while it still can: it is shutting
 * down, or it can no longer prove it is alive. The step goes back as a retry
 * due now, for whichever pod claims the run next.
 */
export class HandedOver extends Error {
  constructor(readonly reason: string) {
    super(`handed over: ${reason}`);
    this.name = 'HandedOver';
  }
}

/** An advance asked of a pod that is shutting down. Thrown so the scheduler delivers it elsewhere. */
export class PodStopping extends Error {
  constructor() {
    super('this pod is shutting down');
    this.name = 'PodStopping';
  }
}

export const ErrorKinds = {
  StreamStalled: 'stream_stalled',
  MaxTurns: 'max_turns',
  OutputInvalid: 'structured_output_invalid',
  ResponseTooLong: 'response_too_long',
  ContentFilter: 'content_filter',
  ModelError: 'model_error',
  ToolDenied: 'tool_denied',
  /** The tool ran and answered with an error. */
  ToolError: 'tool_error',
  /** The call could not be dispatched: its input did not match the tool's schema, say. */
  ToolInputInvalid: 'tool_input_invalid',
  InterruptExpired: 'interrupt_expired',
  WorkflowInvalid: 'workflow_invalid',
  SubRunFailed: 'sub_run_failed',
  LostPod: 'lost_pod',
  /** The claim asks for more than its limit could ever give. Waiting never helps. */
  LimitImpossible: 'limit_impossible',
  ExpressionFailed: 'expression_failed',
  /** A repeat ran `maxIterations` and its `until` never held. */
  RepeatExhausted: 'repeat_exhausted',
  /** A stream that produced no assistant message at all. Retryable. */
  EmptyStream: 'empty_stream',
  Cancelled: 'cancelled',
  /** No orchestrator for the run's process kind. */
  UnknownKind: 'unknown_kind',
  /** No executor for the step's kind. */
  UnknownStep: 'unknown_step',
  /** A frame failed with no error recorded. */
  Unknown: 'unknown',
  /** `compact: 'now'` with no conversation, or no policy resolved for it. */
  CompactionUnavailable: 'compaction_unavailable',
  /** The prompt is more than the model takes. Terminal: junction will not cut a caller's history on its own. */
  ContextOverflow: 'context_overflow',
  /** The turn asks for something the model cannot do: tools of a structured-only model, say. */
  ModelUnsupported: 'model_unsupported',
  /** A context plugin's endpoint did not answer: down, slow, or rate limiting. Retryable. */
  ContextUnavailable: 'context_unavailable',
  /** A context plugin's endpoint answered with something a turn cannot take, or refused the request. Terminal. */
  ContextInvalid: 'context_invalid',
  /** A credential lookup did not answer, or answered with no usable key: down, slow, or rate limiting. Retryable. */
  CredentialUnavailable: 'credential_unavailable',
  /** A credential lookup refused junction's request: its secret does not match. Terminal. */
  CredentialRefused: 'credential_refused',
  /** The provider refused a key a lookup gave earlier and junction had kept; asked again on the retry. Retryable. */
  CredentialStale: 'credential_stale',
} as const;

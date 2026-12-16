import { HarnessError } from './errors.js';
import {
  ConversationDiverged,
  MissingProviderCredential,
  NotFound,
} from '../../kernel/index.js';

/**
 * Why a step failed, as a closed set.
 *
 * Closed because it is a metric label and because a caller matches on it. The
 * provider's own message is not a member of any set and goes in
 * `errorMessage`, where it costs nothing.
 */
export enum ErrorKind {
  /** The credential was refused. Retrying spends nothing and fixes nothing. */
  ProviderAuth = 'provider_auth',
  /** A malformed or unsupported request. The next attempt is identical. */
  ProviderBadRequest = 'provider_bad_request',
  /** The prompt does not fit. junction does not own the caller's history. */
  ContextOverflow = 'context_overflow',
  /** The binding names a model this install cannot reach. */
  UnknownModel = 'unknown_model',
  /** A tool's `inputSchema` is not valid JSON Schema. */
  InvalidToolSchema = 'invalid_tool_schema',
  /** A tool call and its result could not be paired. Loud on purpose. */
  UnpairedToolCall = 'unpaired_tool_call',
  /** `byok_only` and no working credential. Never a silent fallback. */
  ProviderCredentialMissing = 'provider_credential_missing',
  /** Somebody pressed stop. */
  Cancelled = 'cancelled',
  /** The cost exceeds the bucket's whole capacity. Waiting never helps. */
  LimitImpossible = 'limit_impossible',
  /** The caller's history does not extend ours. */
  Diverged = 'conversation_diverged',

  /** Rate limited by the provider. Their `Retry-After` is honoured. */
  ProviderRateLimited = 'provider_rate_limited',
  /** A 5xx, an `overloaded_error`, anything of theirs that is transient. */
  ProviderUnavailable = 'provider_unavailable',
  /** The socket died. Not a cancellation — see below. */
  Transport = 'transport',
  /** A stream that produced no assistant message at all. */
  EmptyStream = 'empty_stream',
  /** Anything we did not anticipate. Retried, then given up on. */
  Unknown = 'unknown',
}

export interface Classified {
  /** An `ErrorKind`, or one of the harness's own kinds — both closed sets. */
  kind: string;
  /** True when retrying cannot possibly help. */
  terminal: boolean;
  message: string;
  /**
   * The provider's own backoff, when they gave one.
   *
   * Used as the frame's retry delay in place of the policy's backoff, so the
   * wait is *theirs* rather than ours — a provider that says "come back in 30s" knows
   * something our exponential backoff does not.
   */
  retryAfterMs?: number;
}

/**
 * Whether an abort was somebody pressing stop, or the socket dying.
 *
 * **The distinction carrying the most weight in this file.** Both surface as
 * an `AbortError` and they mean opposite things: a cancellation must be
 * terminal, or the step's retry cheerfully re-opens the stream and cancel becomes a
 * no-op; a dead socket must be retryable, or a blip ends somebody's turn.
 *
 * The only reliable signal is that *we* aborted the controller **with a
 * reason**. A transport-level abort carries none, because nothing chose it.
 */
export function isUserCancellationAbort(error: unknown): boolean {
  if (!isAbort(error)) return false;
  const cause = (error as { cause?: unknown }).cause;
  return cause !== undefined && cause !== null;
}

function isAbort(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name === 'AbortError' || error.name === 'TimeoutError';
}

/** Anything that reads like an HTTP status on a provider error. */
/**
 * The HTTP status, looking through a wrapper or two: the AI SDK's
 * `RetryError` keeps the provider's error as `lastError`, and an error
 * rethrown with context keeps it as `cause`. Missing it would turn a
 * terminal 400 into an unknown, which is retried.
 */
export function statusOf(error: unknown): number | undefined {
  let current = error as { statusCode?: unknown; status?: unknown; lastError?: unknown; cause?: unknown } | null | undefined;
  for (let depth = 0; current && depth < 4; depth += 1) {
    const value = current.statusCode ?? current.status;
    if (typeof value === 'number') return value;
    current = (current.lastError ?? current.cause) as typeof current;
  }
  return undefined;
}

function headersOf(error: unknown): Record<string, string> {
  const candidate = error as { responseHeaders?: Record<string, string> } | null;
  return candidate?.responseHeaders ?? {};
}

function retryAfterFrom(error: unknown): number | undefined {
  const header = headersOf(error)['retry-after'];
  if (!header) return undefined;

  // Seconds is the common form; an HTTP date is legal and rare.
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, Math.round(seconds * 1000));

  const at = Date.parse(header);
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now());
}

const TRANSPORT_SIGNATURES = [
  'econnreset',
  'econnrefused',
  'epipe',
  'etimedout',
  'socket hang up',
  'fetch failed',
  'premature close',
  'terminated',
  'network error',
];

/**
 * The one table that decides whether the harness retries a failed frame.
 *
 * Getting a row wrong is expensive in one of two directions: a terminal error
 * classified as retryable is a retry storm against a provider that will refuse
 * every attempt identically, and a retryable error classified as terminal is a
 * customer's turn lost to a blip.
 *
 * Order matters. Our own domain errors are checked before anything is inferred
 * from a status, because they already know the answer.
 */
export function classify(error: unknown): Classified {
  const message = error instanceof Error ? error.message : String(error);

  // ── things we decided ourselves ─────────────────────────────────────────
  // The thrower already classified it; nothing below knows better.
  if (error instanceof HarnessError) {
    return {
      kind: error.kind,
      terminal: error.terminal,
      message,
      ...(error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}),
    };
  }
  if (error instanceof MissingProviderCredential) {
    return { kind: ErrorKind.ProviderCredentialMissing, terminal: true, message };
  }
  if (error instanceof ConversationDiverged) {
    return { kind: ErrorKind.Diverged, terminal: true, message };
  }
  if (error instanceof NotFound) {
    return { kind: ErrorKind.UnknownModel, terminal: true, message };
  }

  // Checked before the generic abort branch below, which is the whole point.
  if (isUserCancellationAbort(error)) {
    return { kind: ErrorKind.Cancelled, terminal: true, message };
  }

  // ── the provider's answer ───────────────────────────────────────────────
  const status = statusOf(error);

  if (status === 401 || status === 403) {
    /*
     * Terminal, and never a fallback to a platform credential.
     *
     * A BYOK key that was revoked is exactly this, and quietly falling back is
     * the one failure mode that costs real money and produces no signal — the
     * tenant's bill is fine and ours is not, and nothing anywhere says why.
     */
    return { kind: ErrorKind.ProviderAuth, terminal: true, message };
  }

  if (status === 429) {
    return {
      kind: ErrorKind.ProviderRateLimited,
      terminal: false,
      message,
      ...(retryAfterFrom(error) !== undefined ? { retryAfterMs: retryAfterFrom(error) } : {}),
    };
  }

  if (status !== undefined && status >= 500) {
    return { kind: ErrorKind.ProviderUnavailable, terminal: false, message };
  }

  if (status === 400 || status === 422) {
    // Context overflow is a 400 with a recognisable shape, and it deserves its
    // own kind: junction deliberately does not own the caller's history
    // strategy, so it returns this terminally and lets them decide.
    // Anthropic: "prompt is too long". OpenAI: "maximum context length",
    // `context_length_exceeded`. Google: "input token count exceeds". Not a
    // bare "context", which unrelated 400s mention too.
    if (/prompt is too long|maximum context|context length|context_length_exceeded|context window|too many tokens|input token count/i.test(message)) {
      return { kind: ErrorKind.ContextOverflow, terminal: true, message };
    }
    // The next attempt sends the same bytes and gets the same answer.
    return { kind: ErrorKind.ProviderBadRequest, terminal: true, message };
  }

  // ── the transport ───────────────────────────────────────────────────────
  const lower = message.toLowerCase();
  if (TRANSPORT_SIGNATURES.some((signature) => lower.includes(signature))) {
    return { kind: ErrorKind.Transport, terminal: false, message };
  }

  // An abort that is not a cancellation: the socket went away underneath us.
  if (isAbort(error)) {
    return { kind: ErrorKind.Transport, terminal: false, message };
  }

  if (/overloaded/i.test(message)) {
    return { kind: ErrorKind.ProviderUnavailable, terminal: false, message };
  }

  // Retried rather than given up on, because the alternative — treating every
  // surprise as terminal — turns one unrecognised transient into a lost turn.
  // The step's retry policy (`maxAttempts`, `maxDurationMs`) is what stops
  // this being forever.
  return { kind: ErrorKind.Unknown, terminal: false, message };
}

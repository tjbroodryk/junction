/**
 * Errors the domain raises on its own terms. They carry no HTTP status — the
 * interface layer maps them (see `DomainExceptionFilter`), which keeps the
 * domain free of transport concerns, and the harness's `classify` maps the
 * same set onto terminal-versus-retryable, which is a different question with
 * the same inputs.
 */
export abstract class DomainError extends Error {
  abstract readonly code: string;

  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

/** An operation would have left an aggregate in an illegal state. */
export class InvariantViolation extends DomainError {
  readonly code = 'invariant_violation';
}

/**
 * A submitted definition does not hold together. Carries every problem, each
 * with a JSON Pointer into what was sent, so a caller fixes them all in one go.
 */
export class DefinitionInvalid extends DomainError {
  readonly code = 'definition_invalid';

  constructor(readonly problems: readonly { path: string; message: string }[]) {
    super(
      problems.length === 1
        ? `The definition has a problem at ${problems[0]?.path || '/'}: ${problems[0]?.message}`
        : `The definition has ${problems.length} problems; the first, at ${problems[0]?.path || '/'}: ${problems[0]?.message}`,
    );
  }
}

/** The caller asked for something that does not exist. */
export class NotFound extends DomainError {
  readonly code = 'not_found';

  constructor(
    readonly resource: string,
    readonly id: string,
  ) {
    super(`${resource} "${id}" does not exist`);
  }
}

/**
 * We could not establish who is calling at all — no key, or one that does not
 * check out.
 *
 * The distinction from `ActionNotPermitted` is the one between 401 and 403,
 * and it is worth keeping sharp: this means "send a key", that means "we know
 * which tenant you are and the answer is still no".
 */
export class AuthenticationFailed extends DomainError {
  readonly code = 'authentication_failed';
}

/** The tenant is known but their key does not carry the scope this route needs. */
export class ActionNotPermitted extends DomainError {
  readonly code = 'action_not_permitted';
}

/** The action is legal but the thing is not in a state that allows it now. */
export class ConflictingState extends DomainError {
  readonly code = 'conflicting_state';
}

/** A conversation the model can't take, even after compacting it. Nothing automatic is left to try. */
export class ContextOverflow extends DomainError {
  readonly code = 'context_overflow';
}

/**
 * Something this product depends on could not do its job.
 *
 * Distinct from every error above it, which are all *our* answers about our own
 * state: this one is a report about somebody else's. The distinction earns its
 * place at the edge, where an anonymous 500 and a described 503 read very
 * differently — the message on one of these is user-facing prose, the failure's
 * origin is `dependency`, and the underlying error goes on `cause` for the log.
 */
export class DependencyUnavailable extends DomainError {
  readonly code = 'dependency_unavailable';

  constructor(
    /** What let us down, in this product's words — `anthropic`, not a URL. */
    readonly dependency: string,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message);
    if (options?.cause !== undefined) this.cause = options.cause;
  }
}

/**
 * A `byok_only` tenant with no working credential for the provider a step
 * needs.
 *
 * Terminal, loudly, and never a fallback to a platform credential — see `KeyMode`.
 */
export class MissingProviderCredential extends DomainError {
  readonly code = 'provider_credential_missing';

  constructor(
    readonly provider: string,
    message: string,
  ) {
    super(message);
  }
}

/**
 * The caller sent history that does not extend what is stored.
 *
 * Carries the stored tail so the caller can reconcile without a second
 * round trip — the whole reason this is not a bare 422.
 */
export class ConversationDiverged extends DomainError {
  readonly code = 'conversation_diverged';

  constructor(
    message: string,
    readonly storedMessageIds: readonly string[],
  ) {
    super(message);
  }
}

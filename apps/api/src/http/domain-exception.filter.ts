import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import type { Response } from 'express';
import {
  ActionNotPermitted,
  AuthenticationFailed,
  ConflictingState,
  ContextOverflow,
  ConversationDiverged,
  DefinitionInvalid,
  DependencyUnavailable,
  DomainError,
  InvariantViolation,
  MissingProviderCredential,
  NotFound,
} from '../kernel/index.js';

/**
 * Translates domain errors into HTTP.
 *
 * The only place that knows both vocabularies, which is what lets a service
 * raise `ConflictingState` without importing a status code — and what lets
 * the *other* consumer of the same errors, the harness's `classify`, map the
 * same set onto terminal-versus-retryable without either mapping knowing about
 * the other.
 */
@Catch(DomainError)
export class DomainExceptionFilter implements ExceptionFilter<DomainError> {
  private readonly logger = new Logger(DomainExceptionFilter.name);

  catch(error: DomainError, host: ArgumentsHost): void {
    const status = statusFor(error);

    /*
     * A described failure is logged as a line; an undescribed one as a crash.
     *
     * `DependencyUnavailable` already says what happened in a sentence written
     * to be read, and our stack through it is the least interesting part —
     * what an operator wants is the cause, which is why it is on `cause`.
     * Everything else reaching a 5xx is something we did not anticipate, and
     * for those the stack is the point.
     */
    if (error instanceof DependencyUnavailable) {
      this.logger.warn(`${error.message} (${describe(error.cause)})`);
    } else if (status >= HttpStatus.INTERNAL_SERVER_ERROR) {
      this.logger.error(error.message, error.stack);
    }

    const response = host.switchToHttp().getResponse<Response>();

    if (error instanceof DefinitionInvalid) {
      response.status(status).json({ statusCode: status, error: error.code, message: error.message, problems: error.problems });
      return;
    }

    if (error instanceof ConversationDiverged) {
      // The stored tail rides along, so a caller can reconcile without a
      // second round trip — which is the whole reason this is not a bare 422.
      response.status(status).json({
        statusCode: status,
        error: error.code,
        message: error.message,
        storedMessageIds: error.storedMessageIds,
      });
      return;
    }

    response.status(status).json({
      statusCode: status,
      error: error.code,
      message: error.message,
    });
  }
}

function statusFor(error: DomainError): number {
  if (error instanceof AuthenticationFailed) return HttpStatus.UNAUTHORIZED;
  if (error instanceof NotFound) return HttpStatus.NOT_FOUND;
  if (error instanceof ActionNotPermitted) return HttpStatus.FORBIDDEN;
  if (error instanceof ConflictingState) return HttpStatus.CONFLICT;
  if (error instanceof MissingProviderCredential) return HttpStatus.UNPROCESSABLE_ENTITY;
  if (error instanceof ConversationDiverged) return HttpStatus.UNPROCESSABLE_ENTITY;
  if (error instanceof InvariantViolation) return HttpStatus.UNPROCESSABLE_ENTITY;
  if (error instanceof DefinitionInvalid) return HttpStatus.UNPROCESSABLE_ENTITY;
  if (error instanceof ContextOverflow) return HttpStatus.UNPROCESSABLE_ENTITY;
  // Nothing is wrong *here*: the request was well formed and we could not
  // carry it out because something we depend on would not play its part.
  if (error instanceof DependencyUnavailable) return HttpStatus.SERVICE_UNAVAILABLE;
  return HttpStatus.INTERNAL_SERVER_ERROR;
}

function describe(cause: unknown): string {
  if (cause instanceof Error) return `${cause.name}: ${cause.message}`;
  return cause === undefined ? 'no cause recorded' : String(cause);
}

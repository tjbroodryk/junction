import { AsyncLocalStorage } from 'node:async_hooks';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { Metrics } from '../observability/metrics.js';
import { instrumented, outcomeRecorder } from '@junction/observability';
import { DATABASE, type Database, type Queryable } from './database.module.js';

interface Scope {
  tx: Queryable;
  effects: (() => Promise<void> | void)[];
}

/**
 * Runs work inside one database transaction.
 *
 * A seam, so a caller can say "these writes land together or not at all"
 * without knowing that the answer involves Postgres — and so the one rule that
 * matters can be enforced in one place: **anything that leaves the process
 * waits for the commit.** A notification delivered from inside a transaction
 * is a claim about state that may still be rolled back, and nothing outside
 * the database will roll back with it.
 */
export interface UnitOfWork {
  /**
   * Opens a transaction, runs `work` inside it, and commits. Nested calls join
   * the transaction already in progress rather than opening a second one.
   */
  run<T>(work: () => Promise<T>): Promise<T>;

  /**
   * Defers a side effect until after the transaction commits — or runs it now
   * if there is no transaction open.
   */
  afterCommit(effect: () => Promise<void> | void): void;

  /** The transaction if one is open, the pool otherwise. */
  readonly queryable: Queryable;

  /** Whether `queryable` is a transaction: a write in one cannot be batched with writes outside it. */
  readonly inTransaction: boolean;
}

export const UNIT_OF_WORK = Symbol('UnitOfWork');

/**
 * The ambient transaction, carried without threading a handle through
 * everything.
 *
 * `AsyncLocalStorage` rather than a parameter because the alternative is a
 * transaction argument on every repository method and every caller in between
 * — and a single place that forgets to pass it writes outside the transaction
 * while looking exactly like code that does not. Here, a repository asks
 * `queryable` and is correct by default.
 *
 * The context does not cross into work the transaction does not wait for,
 * which is the property a step relies on: each of its writes opens its own
 * short transaction, and the long gap in between — the model call — is
 * running with no scope and therefore no connection held.
 */
@Injectable()
export class PgUnitOfWork implements UnitOfWork {
  private readonly logger = new Logger(PgUnitOfWork.name);
  private readonly scopes = new AsyncLocalStorage<Scope>();

  constructor(@Inject(DATABASE) private readonly database: Database) {}

  async run<T>(work: () => Promise<T>): Promise<T> {
    // Joining rather than nesting: a second `BEGIN` would be a savepoint with
    // its own commit, and a caller asking for atomicity would silently get
    // half of it.
    if (this.scopes.getStore()) return work();

    const effects: Scope['effects'] = [];

    // Measured around the transaction only, so the sample is the time a
    // connection was held and rows were locked — not the time the request
    // took. When this diverges from the step duration the difference is the
    // model call, which is exactly what it should be.
    const result = await instrumented(
      'db.transaction',
      undefined,
      outcomeRecorder(Metrics.TransactionDuration, {}),
      () => this.database.transaction((tx) => this.scopes.run({ tx, effects }, work)),
    );

    // Past the point of no return: the transaction has committed, so a failing
    // side effect is a failed side effect and not a reason to unwind a change
    // that has already happened.
    for (const effect of effects) {
      try {
        await effect();
      } catch (error) {
        this.logger.warn(`A post-commit effect failed: ${String(error)}`);
      }
    }
    return result;
  }

  afterCommit(effect: () => Promise<void> | void): void {
    const scope = this.scopes.getStore();
    if (!scope) {
      // Nothing to wait for — this is already after any commit there was.
      void Promise.resolve(effect()).catch((error: unknown) =>
        this.logger.warn(`An immediate effect failed: ${String(error)}`),
      );
      return;
    }
    scope.effects.push(effect);
  }

  get queryable(): Queryable {
    return this.scopes.getStore()?.tx ?? this.database;
  }

  get inTransaction(): boolean {
    return this.scopes.getStore() !== undefined;
  }
}

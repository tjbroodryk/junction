import type { Queryable } from './database.module.js';

interface Preparable<R> {
  prepare(name: string): { execute(values?: Record<string, unknown>): Promise<R> };
}

/**
 * A query whose SQL text is built once per connection source and reused,
 * with `sql.placeholder`s for what changes between calls.
 *
 * Drizzle builds a query's text from scratch on every call, walking every
 * chunk and every selected column, and under load that was about 40% of the
 * API's CPU: more than Postgres took to answer. The fixed-shape queries a
 * step makes every time go through here instead.
 *
 * Kept per Drizzle session: the pool's lives as long as the process, so a
 * query outside a transaction is built once; a transaction has its own, so
 * one inside a transaction is built for that transaction, as before, and
 * runs on its connection. Unnamed, so Postgres still parses each one: a named
 * statement would break behind a transaction-mode pooler, and Postgres was
 * not where the time went.
 */
export class Prepared<R> {
  private readonly bySession = new WeakMap<object, ReturnType<Preparable<R>['prepare']>>();

  constructor(private readonly build: (db: Queryable) => Preparable<R>) {}

  execute(db: Queryable, values: Record<string, unknown> = {}): Promise<R> {
    const session = (db as unknown as { _: { session: object } })._.session;
    let prepared = this.bySession.get(session);
    if (!prepared) {
      prepared = this.build(db).prepare('');
      this.bySession.set(session, prepared);
    }
    return prepared.execute(values);
  }
}

import { createHash } from 'node:crypto';
import { Global, Inject, Logger, Module, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { JUNCTION_CONFIG, type JunctionConfig } from '../config.js';
import { Metrics } from '../observability/metrics.js';
import * as schema from './schema.js';

export type Database = ReturnType<typeof drizzle<typeof schema>>;

/**
 * What a repository actually needs: the query methods, satisfied by both the
 * pool handle and a transaction. Typed as the subset so a repository cannot
 * accidentally call `transaction` on something that is already one.
 */
export type Queryable = Pick<
  Database,
  'select' | 'selectDistinct' | 'insert' | 'update' | 'delete' | 'execute'
>;

/** The query handle every repository and read model resolves. */
export const DATABASE = Symbol('Database');

/**
 * The pool itself, exposed separately because a few things need a raw
 * connection rather than a query builder — `LISTEN` most of all, which holds a
 * session for its lifetime and must never be handed back to the pool.
 */
export const DATABASE_POOL = Symbol('DatabasePool');

/**
 * The connection string, exposed so a component that opens its own dedicated
 * connection does not have to re-derive it from config.
 */
export const DATABASE_URL = Symbol('DatabaseUrl');

/**
 * pg's `query`, as every overload of it is shaped once the arguments are in
 * hand. Only used to hold onto the original while it is being wrapped.
 */
type IssueQuery = (...args: readonly unknown[]) => unknown;

/**
 * One connection, one question at a time.
 *
 * `pg` has always queued a query issued while its connection was busy, and
 * that queue is what carries every concurrent read inside a transaction. A
 * `Promise.all` over six lookups in a repository is six calls on the single
 * client `BEGIN` reserved, and pg quietly ran them one after another. It now
 * warns that it is doing so, and drops the queue in pg@9 — which turns those
 * six into a runtime failure on the write path.
 *
 * So the queue moves here. Nothing about the timing changes, because those
 * queries were never running at the same time; what changes is that the
 * serialising is ours and survives the upgrade. The fan-outs stay worth
 * writing either way — outside a transaction `queryable` is the pool, and each
 * of the six gets a connection of its own.
 *
 * Only the promise form is chained. A callback, or a submittable like a
 * cursor, answers through its own channel and hands back nothing to chain on;
 * pg's own queue still covers those. `pool.query` is the callback form, so
 * that is every query outside a transaction.
 *
 * Every query is timed from being sent to its answer being handled
 * (`junction_db_query_seconds`), so a busy event loop counts.
 */
export function oneQueryAtATime(client: pg.PoolClient): void {
  const issue = client.query.bind(client) as unknown as IssueQuery;
  let inFlight: Promise<unknown> = Promise.resolve();
  const timed = (sent: number) => () => Metrics.DbQuery.observe({}, (performance.now() - sent) / 1_000);

  const serialised: IssueQuery = (...args) => {
    const [config, values, callback] = args;
    const submittable = typeof (config as { submit?: unknown } | null)?.submit === 'function';
    if (submittable) return issue(...args);
    const at = typeof callback === 'function' ? 2 : typeof values === 'function' ? 1 : -1;
    if (at >= 0) {
      const answer = args[at] as (...results: unknown[]) => void;
      const done = timed(performance.now());
      const wrapped = [...args];
      wrapped[at] = (...results: unknown[]) => {
        done();
        answer(...results);
      };
      return issue(...wrapped);
    }

    const answered = inFlight.then(() => {
      const reply = issue(...args) as Promise<unknown>;
      void reply.then(timed(performance.now()), () => undefined);
      return reply;
    });
    // Caught on the chain rather than on the caller's copy, which still
    // rejects: one failed query is not a reason for the next one never to be
    // sent, and an unhandled rejection here would be ours rather than theirs.
    inFlight = answered.catch(() => undefined);
    return answered;
  };

  client.query = serialised as unknown as typeof client.query;
}

/** Statements one connection keeps prepared; past it, a new one goes unnamed, planned each time. */
const PREPARED_PER_CONNECTION = 500;

/**
 * Every statement as a named prepared statement, named by its text, so the
 * connection plans it once and runs the plan after. With `plan_cache_mode`
 * `force_generic_plan` that plan is a generic one from the first call.
 *
 * It matters for locks more than for planning time. Planning opens, and
 * locks, every index of every table a statement names, to choose among
 * them; a cached plan locks the tables and only the indexes it uses. A read
 * of a run, its frames and its interrupts plans past the 16 locks a backend
 * keeps to itself, and the rest go to the shared lock table, whose partition
 * locks are what a busy database then waits on (`LWLock/LockManager`).
 *
 * pg prepares a name once per connection and binds it after. Each prepared
 * statement costs the server memory for as long as the connection lives,
 * and statement text varies with an `IN` list's length, so a connection
 * keeps at most `PREPARED_PER_CONNECTION`.
 */
export function namedStatements(client: pg.PoolClient): void {
  const issue = client.query.bind(client) as unknown as IssueQuery;
  const named = new Set<string>();
  const nameOf = (text: string): string | undefined => {
    const name = `q_${createHash('sha1').update(text).digest('hex').slice(0, 20)}`;
    if (named.has(name)) return name;
    if (named.size >= PREPARED_PER_CONNECTION) return undefined;
    named.add(name);
    return name;
  };

  client.query = ((...args: unknown[]) => {
    const [config, values, ...rest] = args;
    if (typeof config === 'string') {
      const name = nameOf(config);
      if (!name || typeof values === 'function') return issue(...args);
      return issue({ text: config, values, name }, ...rest);
    }
    const query = config as { text?: unknown; name?: unknown; submit?: unknown } | null;
    if (!query || typeof query.text !== 'string' || query.name !== undefined || typeof query.submit === 'function') return issue(...args);
    const name = nameOf(query.text);
    return name ? issue({ ...query, name }, values, ...rest) : issue(...args);
  }) as unknown as typeof client.query;
}

/**
 * Times how long each checkout waits for a connection (what a pool too small
 * for the pod's concurrency costs) and how long it is then held. `pool.query`
 * checks out through `pool.connect` too, so this sees every query.
 */
function timeConnectionWaits(pool: pg.Pool): void {
  const connect = pool.connect.bind(pool) as (callback?: (error: Error | undefined, client?: pg.PoolClient, done?: (release?: unknown) => void) => void) => unknown;
  const waited = (started: number) => Metrics.DbPoolWait.observe({}, (performance.now() - started) / 1_000);
  (pool as unknown as { connect: typeof connect }).connect = (callback) => {
    const started = performance.now();
    if (callback) {
      return connect((error, client, done) => {
        waited(started);
        if (client) timeHold(client);
        // pg-pool's `done` is the same `release` this checkout was given.
        callback(error, client, client ? (release) => client.release(release as Error | boolean | undefined) : done);
      });
    }
    return (connect() as Promise<pg.PoolClient>).then((client) => {
      waited(started);
      timeHold(client);
      return client;
    });
  };
}

/** From checkout to release. pg-pool gives each checkout a fresh `release`, so it is wrapped every time. */
function timeHold(client: pg.PoolClient): void {
  const checkedOut = performance.now();
  const release = client.release.bind(client);
  client.release = ((error?: Error | boolean) => {
    Metrics.DbConnectionHold.observe({}, (performance.now() - checkedOut) / 1_000);
    return release(error);
  }) as typeof client.release;
}

/**
 * The session settings the service runs with: sent at startup when direct,
 * set on the role behind a pooler. `force_generic_plan` is only worth it for
 * named statements, whose plan is cached; an unnamed one is planned on every
 * call either way, and measured no cheaper forced generic (docs/rds-proxy.md),
 * while a custom plan prunes partitions a generic one locks.
 */
export function sessionSettings(synchronousCommit: 'on' | 'off', pooler: 'none' | 'transaction'): Record<string, string> {
  switch (pooler) {
    case 'none':
      return { synchronous_commit: synchronousCommit, plan_cache_mode: 'force_generic_plan' };
    case 'transaction':
      return { synchronous_commit: synchronousCommit };
  }
}

/**
 * A pool as the service runs one: its session settings, the serialising and
 * the timings. See `DatabaseConfig` for the trade `synchronousCommit` makes.
 *
 * Through a transaction-mode pooler (`pooler: 'transaction'`) a connection
 * is not a session, so nothing is sent that a session would keep:
 * `synchronous_commit` comes from `ALTER ROLE … SET` (`docs/rds-proxy.md`),
 * and statements go unnamed, planned on every call.
 */
export function databasePool(url: string, options: { max: number; synchronousCommit: 'on' | 'off'; pooler: 'none' | 'transaction' }): pg.Pool {
  const direct = options.pooler === 'none';
  const pool = new pg.Pool({
    connectionString: url,
    max: options.max,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    // Sent with the startup packet, so it costs no round trip. Generic plans
    // (`namedStatements`) doubled the two-million test's throughput over
    // planning every statement.
    options: direct
      ? Object.entries(sessionSettings(options.synchronousCommit, options.pooler))
          .map(([name, value]) => `-c ${name}=${value}`)
          .join(' ')
      : undefined,
  });
  // Once per physical connection, which is the only moment a client is
  // handed over before anyone has queried it. Named first, so the
  // serialising wrapper hands it what to send.
  pool.on('connect', (client) => {
    if (direct) {
      namedStatements(client);
    }
    oneQueryAtATime(client);
  });
  timeConnectionWaits(pool);
  return pool;
}

/**
 * The settings a connection actually has that differ from the ones the
 * service runs with: none when it sent them itself, and the role's
 * defaults gone missing when it did not. Read with `current_setting`,
 * which pins nothing.
 */
export async function missingSessionSettings(pool: pg.Pool, synchronousCommit: 'on' | 'off', pooler: 'none' | 'transaction'): Promise<string[]> {
  const wanted = sessionSettings(synchronousCommit, pooler);
  const names = Object.keys(wanted);
  const { rows } = await pool.query<{ name: string; setting: string }>('SELECT name, current_setting(name) AS setting FROM unnest($1::text[]) AS name', [names]);
  return rows.filter((row) => row.setting !== wanted[row.name]).map((row) => `${row.name} is ${row.setting}, not ${wanted[row.name]}`);
}

/**
 * Postgres, once, for the whole process.
 *
 * Global because persistence is kernel infrastructure in the same way the
 * clock is: a context should declare the repository it needs, not re-import
 * the plumbing underneath it.
 *
 * The pool is sized for a pod, not for the cluster. Postgres' connection limit
 * is a cluster-wide budget, and `max` multiplies by replica count. It also has
 * to be read against what a step does: a step holds *no* connection for the
 * length of a model call, because every write in a step is its own short
 * transaction. That is the whole reason the harness's advance is shaped the
 * way it is.
 */
@Global()
@Module({
  providers: [
    {
      provide: DATABASE_URL,
      inject: [JUNCTION_CONFIG],
      useFactory: (config: JunctionConfig) => config.database.url,
    },
    {
      provide: DATABASE_POOL,
      inject: [JUNCTION_CONFIG],
      useFactory: (config: JunctionConfig) =>
        databasePool(config.database.url, { max: config.database.poolMax, synchronousCommit: config.database.synchronousCommit, pooler: config.database.pooler }),
    },
    {
      provide: DATABASE,
      inject: [DATABASE_POOL],
      useFactory: (pool: pg.Pool) => drizzle(pool, { schema }),
    },
  ],
  exports: [DATABASE, DATABASE_POOL, DATABASE_URL],
})
export class DatabaseModule implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger('Database');

  constructor(
    @Inject(DATABASE_POOL) private readonly pool: pg.Pool,
    @Inject(JUNCTION_CONFIG) private readonly config: JunctionConfig,
  ) {}

  /** Said, not refused: a database that is down at boot is the leases' and the retries' to ride out. */
  async onApplicationBootstrap(): Promise<void> {
    if (this.config.database.pooler === 'none') {
      return;
    }
    try {
      const missing = await missingSessionSettings(this.pool, this.config.database.synchronousCommit, this.config.database.pooler);
      if (missing.length > 0) {
        this.logger.warn(`the role's defaults are not what the service runs with (${missing.join('; ')}). ALTER ROLE … IN DATABASE … SET them; see docs/rds-proxy.md.`);
      }
    } catch (error) {
      this.logger.warn(`could not read the session settings: ${String(error)}`);
    }
  }

  /**
   * Pods are cattle: Kubernetes sends SIGTERM and starts counting. Draining the
   * pool here is what turns a rolling deploy into a clean handover instead of a
   * burst of connection-reset errors on the way out.
   */
  async onApplicationShutdown(): Promise<void> {
    await this.pool.end();
  }
}

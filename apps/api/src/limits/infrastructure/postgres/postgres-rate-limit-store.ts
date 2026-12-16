import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { JUNCTION_CONFIG, type JunctionConfig } from '../../../config.js';
import { DATABASE, type Database } from '../../../database/database.module.js';
import { ReservationId } from '../../../kernel/index.js';
import type { RateLimitStore, TakeInput } from '../../application/rate-limit-store.js';
import { book, type KeyPolicy, type KeyState } from '../../domain/gcra.js';
import type { KeyLevel } from '../../application/rate-limit-store.js';
import { TakeOutcome, type ActualUsage, type KeyCost, type Queued, type TakeVerdict } from '../../domain/verdict.js';
import {
  paceStatement,
  lockBucketsStatement,
  makeBucketsStatement,
  policiesStatement,
  policyOf,
  refundStatement,
  settleStatement,
  takeStatement,
  takeTogetherStatement,
  type CommitOverride,
  type PolicyRow,
  type TakeRow,
  type TakeTogetherRow,
} from './rate-limit-store.sql.js';

/** `rate_limit_bucket` and `rate_limit_reservation`, booked against the database's clock. */
@Injectable()
export class PostgresRateLimitStore implements RateLimitStore {
  private readonly leaseMs: number;
  /** `JunctionConfig.rateLimitSyncCommit`, or null where the session's own `synchronous_commit` already is that. */
  private readonly syncCommit: CommitOverride;

  constructor(
    @Inject(DATABASE) private readonly db: Database,
    @Inject(JUNCTION_CONFIG) config: JunctionConfig,
  ) {
    this.leaseMs = config.leases.reservationMs;
    const sync = config.rateLimitSyncCommit;
    this.syncCommit = sync === (config.database.synchronousCommit === 'on') ? null : sync;
  }

  async take(input: TakeInput, waitKeys: readonly string[]): Promise<TakeVerdict | Queued> {
    const costs = Object.fromEntries(input.costs.map((entry) => [entry.resourceKey, entry.cost]));
    const statement = () =>
      takeStatement({
        tenantId: input.tenantId.value,
        reservationId: input.reservationId.value,
        costsJson: JSON.stringify(costs),
        surface: input.surface,
        leaseMs: this.leaseMs,
        waitKeys,
        sync: this.syncCommit,
      });
    let row = (await this.db.execute<TakeRow>(statement())).rows[0];
    // A key's first take: its row is made, then the take asked again.
    if (row?.outcome === 'missing' && row.missing?.length) {
      await this.db.execute(makeBucketsStatement(row.missing));
      row = (await this.db.execute<TakeRow>(statement())).rows[0];
    }
    return interpret(row, input);
  }

  async takeTogether(inputs: readonly TakeInput[], waitKeys: readonly string[]): Promise<{ waitMs: number } | null> {
    const tenants = new Set(inputs.map((input) => input.tenantId.value));
    if (inputs.length === 0 || tenants.size !== 1) return null;
    const requests = inputs.map((input) => ({
      id: input.reservationId.value,
      surface: input.surface,
      costs: Object.fromEntries(input.costs.filter((entry) => entry.cost >= 0).map((entry) => [entry.resourceKey, entry.cost])),
    }));
    const statement = () =>
      takeTogetherStatement({ tenantId: [...tenants][0]!, requestsJson: JSON.stringify(requests), leaseMs: this.leaseMs, waitKeys, sync: this.syncCommit });
    let row = (await this.db.execute<TakeTogetherRow>(statement())).rows[0];
    if (row?.outcome === 'missing' && row.missing?.length) {
      await this.db.execute(makeBucketsStatement(row.missing));
      row = (await this.db.execute<TakeTogetherRow>(statement())).rows[0];
    }
    if (row?.outcome === 'together') return { waitMs: Math.max(0, Math.ceil(Number(row.wait_ms ?? 0))) };
    if (row?.outcome === 'unpoliced') return { waitMs: 0 };
    return null;
  }

  /**
   * The keys' rows are locked for the transaction and each booking worked
   * out with `book` in TypeScript, since each depends on the ones before it.
   * Takes on the same keys wait for it: a few round trips.
   */
  async takeMany(inputs: readonly TakeInput[], stopKey: string): Promise<TakeVerdict[]> {
    return this.db.transaction(async (tx) => {
      if (this.syncCommit !== null) {
        await tx.execute(sql`SELECT set_config('synchronous_commit', ${this.syncCommit ? 'on' : 'off'}, true)`);
      }
      const keys = [...new Set(inputs.flatMap((input) => input.costs.filter((entry) => entry.cost >= 0).map((entry) => entry.resourceKey)))].sort();
      const policies = new Map<string, KeyPolicy>();
      if (keys.length > 0) {
        const rows = await tx.execute<PolicyRow>(policiesStatement(keys));
        for (const row of rows.rows) policies.set(row.resource_key, policyOf(row));
      }
      const policed = keys.filter((key) => policies.has(key));
      const states = new Map<string, KeyState>();
      let now = Date.now();
      if (policed.length > 0) {
        await tx.execute(makeBucketsStatement(policed));
        const rows = await tx.execute<BucketRow>(lockBucketsStatement(policed));
        for (const row of rows.rows) {
          states.set(row.resource_key, { tat: row.tat === null ? null : Number(row.tat), inUse: Number(row.in_use) });
          now = Number(row.now_ms);
        }
      }
      const ids = inputs.map((input) => input.reservationId.value);
      const existing = new Map(
        (
          await tx.execute<{ id: string; taken: Record<string, string | number>; not_before: string | null }>(
            sql`SELECT id, taken, not_before::text AS not_before FROM rate_limit_reservation WHERE id IN (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})`,
          )
        ).rows.map((row) => [row.id, row]),
      );

      const out: TakeVerdict[] = [];
      const bookings: { id: string; tenant: string; taken: Record<string, number>; surface: string; at: number }[] = [];
      const touched = new Set<string>();
      for (const input of inputs) {
        const replay = existing.get(input.reservationId.value);
        if (replay) {
          const at = replay.not_before ? new Date(replay.not_before).getTime() : now;
          out.push({
            outcome: TakeOutcome.Granted,
            reservationId: input.reservationId,
            waitMs: Math.max(0, Math.ceil(at - now)),
            taken: Object.entries(replay.taken).map(([resourceKey, cost]) => ({ resourceKey, cost: Number(cost) })),
            replayed: true,
          });
          continue;
        }
        const priced = input.costs.filter((entry) => entry.cost >= 0);
        const costs = priced.map((entry) => ({ resourceKey: entry.resourceKey, cost: entry.cost, policy: policies.get(entry.resourceKey) ?? null }));
        const booking = book(now, costs, states);
        if (booking.outcome === TakeOutcome.Impossible) {
          out.push({ outcome: TakeOutcome.Impossible, resourceKey: booking.resourceKey, cost: booking.cost, capacity: booking.capacity });
          continue;
        }
        if (booking.outcome === TakeOutcome.Throttled) {
          out.push({ outcome: TakeOutcome.Throttled, retryAfterMs: Math.max(1, Math.ceil(booking.readyAt - now)), resourceKey: booking.resourceKey });
          if (booking.resourceKey === stopKey) break;
          continue;
        }
        for (const [key, state] of booking.states) {
          states.set(key, state);
          touched.add(key);
        }
        const taken = Object.fromEntries(costs.filter((entry) => entry.policy).map((entry) => [entry.resourceKey, entry.cost]));
        if (Object.keys(taken).length > 0) {
          bookings.push({ id: input.reservationId.value, tenant: input.tenantId.value, taken, surface: input.surface, at: booking.at });
          existing.set(input.reservationId.value, { id: input.reservationId.value, taken, not_before: new Date(booking.at).toISOString() });
        }
        out.push({
          outcome: TakeOutcome.Granted,
          reservationId: input.reservationId,
          waitMs: Math.max(0, Math.ceil(booking.at - now)),
          taken: Object.entries(taken).map(([resourceKey, cost]) => ({ resourceKey, cost })),
          replayed: false,
        });
      }

      if (bookings.length > 0) {
        await tx.execute(sql`
          INSERT INTO rate_limit_reservation (id, tenant_id, taken, surface, lease_until, not_before)
          SELECT b.id, b.tenant, b.taken, b.surface, now() + ${this.leaseMs}::double precision * interval '1 millisecond', to_timestamp(b.at / 1000)
          FROM jsonb_to_recordset(${JSON.stringify(bookings)}::jsonb) AS b(id text, tenant text, taken jsonb, surface text, at numeric)
          ON CONFLICT (id) DO NOTHING
        `);
      }
      if (touched.size > 0) {
        const rows = [...touched].map((key) => ({ key, tat: states.get(key)?.tat ?? null, in_use: states.get(key)?.inUse ?? 0 }));
        await tx.execute(sql`
          UPDATE rate_limit_bucket b SET tat = s.tat, in_use = s.in_use, updated_at = now()
          FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS s(key text, tat numeric, in_use numeric)
          WHERE b.resource_key = s.key
        `);
      }
      return out;
    });
  }

  /** A statement each, in order: each placing moves the clocks the next is placed against. */
  async pace(reservationIds: readonly ReservationId[]): Promise<number[]> {
    const waits: number[] = [];
    for (const reservationId of reservationIds) {
      const result = await this.db.execute<{ wait_ms: string }>(paceStatement(reservationId.value, this.syncCommit));
      waits.push(Math.max(0, Math.ceil(Number(result.rows[0]?.wait_ms ?? 0))));
    }
    return waits;
  }

  async settle(reservationId: ReservationId, actual: ActualUsage): Promise<string[]> {
    const result = await this.db.execute<{ resource_key: string | null }>(settleStatement(reservationId.value, JSON.stringify(actual), this.syncCommit));
    return result.rows.flatMap((row) => (row.resource_key ? [row.resource_key] : []));
  }

  async refund(reservationId: ReservationId, lapsed: boolean): Promise<void> {
    await this.db.execute(refundStatement(reservationId.value, lapsed, this.syncCommit));
  }

  async listLapsed(limit: number): Promise<{ reservationId: ReservationId; keys: string[] }[]> {
    const result = await this.db.execute<{ id: string; keys: string[] } & Record<string, unknown>>(sql`
      SELECT id, ARRAY(SELECT jsonb_object_keys(taken)) AS keys
      FROM rate_limit_reservation
      WHERE settled_at IS NULL AND lease_until <= now()
      ORDER BY lease_until
      LIMIT ${limit}
    `);
    return result.rows.map((row) => ({ reservationId: ReservationId.from(row.id), keys: row.keys }));
  }

  async openKeys(reservationId: ReservationId): Promise<string[] | null> {
    const result = await this.db.execute<{ keys: string[] } & Record<string, unknown>>(sql`
      SELECT ARRAY(SELECT jsonb_object_keys(taken)) AS keys
      FROM rate_limit_reservation
      WHERE id = ${reservationId.value} AND settled_at IS NULL
    `);
    return result.rows[0]?.keys ?? null;
  }

  async renew(reservationId: ReservationId): Promise<void> {
    await this.db.execute(sql`
      UPDATE rate_limit_reservation
      SET lease_until = now() + (${String(this.leaseMs)} || ' milliseconds')::interval
      WHERE id = ${reservationId.value} AND settled_at IS NULL
    `);
  }

  async pruneSettled(before: Date, limit: number): Promise<number> {
    const result = await this.db.execute(sql`
      DELETE FROM rate_limit_reservation WHERE id IN (
        SELECT id FROM rate_limit_reservation
        WHERE settled_at < ${before.toISOString()}::timestamptz
        ORDER BY settled_at
        LIMIT ${limit}
      )
    `);
    return result.rowCount ?? 0;
  }

  async level(resourceKey: string): Promise<KeyLevel> {
    const result = await this.db.execute<{ tat: string | null; in_use: string | null; now_ms: string } & Record<string, unknown>>(sql`
      SELECT b.tat::text AS tat, b.in_use::text AS in_use, (extract(epoch FROM now()) * 1000)::text AS now_ms
      FROM (SELECT 1) AS one LEFT JOIN rate_limit_bucket b ON b.resource_key = ${resourceKey}
    `);
    const row = result.rows[0]!;
    return {
      state: row.in_use === null ? null : { tat: row.tat === null ? null : Number(row.tat), inUse: Number(row.in_use) },
      nowMs: Number(row.now_ms),
    };
  }

  async openReservations(): Promise<number> {
    const result = await this.db.execute<{ count: string } & Record<string, unknown>>(
      sql`SELECT count(*)::text AS count FROM rate_limit_reservation WHERE settled_at IS NULL`,
    );
    return Number(result.rows[0]?.count ?? 0);
  }
}

function interpret(row: TakeRow | undefined, input: TakeInput): TakeVerdict | Queued {
  if (!row) {
    // The statement always returns exactly one row; this is unreachable
    // rather than a case. Refusing beats guessing.
    throw new Error('The rate-limit take returned no verdict row.');
  }
  const taken: KeyCost[] = Object.entries(row.taken ?? {}).map(([resourceKey, cost]) => ({ resourceKey, cost: Number(cost) }));
  const waitMs = Math.max(0, Math.ceil(Number(row.wait_ms ?? 0)));
  switch (row.outcome) {
    case 'replayed':
      return { outcome: TakeOutcome.Granted, reservationId: input.reservationId, waitMs, taken, replayed: true };
    case 'queued':
      return { outcome: TakeOutcome.Queued, resourceKey: row.key ?? 'unknown' };
    case 'unpoliced':
      return { outcome: TakeOutcome.Granted, reservationId: input.reservationId, waitMs: 0, taken: [], replayed: false };
    case 'granted':
      return { outcome: TakeOutcome.Granted, reservationId: input.reservationId, waitMs, taken, replayed: false };
    case 'impossible':
      return { outcome: TakeOutcome.Impossible, resourceKey: row.key ?? 'unknown', cost: Number(row.cost ?? 0), capacity: Number(row.capacity ?? 0) };
    case 'throttled':
      // Floored at one tick: a caller told to come back in 0 ms comes
      // straight back, which is a hot loop rather than a backoff.
      return { outcome: TakeOutcome.Throttled, retryAfterMs: Math.max(1, waitMs), resourceKey: row.key ?? 'unknown' };
    case 'missing':
      throw new Error(`The rate-limit take still found keys without a row after making them: ${(row.missing ?? []).join(', ')}.`);
  }
}

interface BucketRow extends Record<string, unknown> {
  resource_key: string;
  tat: string | null;
  in_use: string;
  now_ms: string;
}

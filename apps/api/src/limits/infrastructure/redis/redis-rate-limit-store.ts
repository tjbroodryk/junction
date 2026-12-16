import { ReservationId } from '../../../kernel/index.js';
import type { RedisClient } from '../../../redis.module.js';
import type { PolicyCache } from '../../application/policy-cache.js';
import type { KeyLevel, RateLimitStore, TakeInput } from '../../application/rate-limit-store.js';
import { emissionMs, type KeyPolicy } from '../../domain/gcra.js';
import {
  TakeOutcome,
  type ActualUsage,
  type KeyCost,
  type Queued,
  type TakeVerdict,
} from '../../domain/verdict.js';
import { redisKeys } from '../../../redis-keys.js';
import { LuaScript } from './lua-script.js';
import { LAPSED, LEVEL, PACE, REFUND, RENEW, SETTLE, TAKE } from './rate-limit-store.lua.js';

const take = new LuaScript(TAKE);
const pace = new LuaScript(PACE);
const settle = new LuaScript(SETTLE);
const refund = new LuaScript(REFUND);
const lapsed = new LuaScript(LAPSED);
const renew = new LuaScript(RENEW);
const level = new LuaScript(LEVEL);

/** `{outcome, key, wait_ms, taken, cost, capacity}`, as `TakeRow`. */
type VerdictReply = [string, string, string, string, string, string];

/**
 * The buckets and reservations in Redis, one script per operation
 * (`rate-limit-store.lua.ts`). Policies come from the pod's `PolicyCache`,
 * matched by Postgres as the SQL take matches them, and go into each script
 * with the keys they govern. A reservation keeps each key's policy as it was
 * taken under, so its settle and refund move the key by the same amount the
 * take did even if the policy changed meanwhile.
 *
 * A settled reservation expires on its own after `RETENTION_MS`, so
 * `pruneSettled` has nothing to do.
 */
export class RedisRateLimitStore implements RateLimitStore {
  constructor(
    private readonly redis: RedisClient,
    private readonly policies: PolicyCache,
    private readonly config: { leaseMs: number; prefix: string },
  ) {}

  async take(input: TakeInput, waitKeys: readonly string[]): Promise<TakeVerdict | Queued> {
    const policies = await this.policies.lookup(input.costs.map((entry) => entry.resourceKey));
    const [reply] = (await this.run(take, [
      'one',
      this.config.leaseMs,
      '',
      JSON.stringify(waitKeys),
      policiesJson(policies),
      JSON.stringify([request(input, policies)]),
    ])) as [VerdictReply];
    return verdictOf(reply, input);
  }

  async takeTogether(
    inputs: readonly TakeInput[],
    waitKeys: readonly string[],
  ): Promise<{ waitMs: number } | null> {
    if (inputs.length === 0 || new Set(inputs.map((input) => input.tenantId.value)).size !== 1)
      return null;
    const priced = inputs.map((input) => ({
      ...input,
      costs: input.costs.filter((entry) => entry.cost >= 0),
    }));
    const policies = await this.policies.lookup(
      priced.flatMap((input) => input.costs.map((entry) => entry.resourceKey)),
    );
    const [outcome, waitMs] = (await this.run(take, [
      'together',
      this.config.leaseMs,
      '',
      JSON.stringify(waitKeys),
      policiesJson(policies),
      JSON.stringify(priced.map((input) => request(input, policies))),
    ])) as [string, string];
    if (outcome === 'together') return { waitMs: Math.max(0, Math.ceil(Number(waitMs))) };
    if (outcome === 'unpoliced') return { waitMs: 0 };
    return null;
  }

  async takeMany(inputs: readonly TakeInput[], stopKey: string): Promise<TakeVerdict[]> {
    const priced = inputs.map((input) => ({
      ...input,
      costs: input.costs.filter((entry) => entry.cost >= 0),
    }));
    const policies = await this.policies.lookup(
      priced.flatMap((input) => input.costs.map((entry) => entry.resourceKey)),
    );
    const replies = (await this.run(take, [
      'many',
      this.config.leaseMs,
      stopKey,
      '[]',
      policiesJson(policies),
      JSON.stringify(priced.map((input) => request(input, policies))),
    ])) as VerdictReply[];
    return replies.map((reply, index) => {
      const verdict = verdictOf(reply, priced[index]!);
      if (verdict.outcome === TakeOutcome.Queued)
        throw new Error('The drain’s takes do not look at the queue.');
      return verdict;
    });
  }

  async pace(reservationIds: readonly ReservationId[]): Promise<number[]> {
    if (reservationIds.length === 0) return [];
    const waits = (await this.run(pace, reservationIds.map((id) => id.value))) as string[];
    return waits.map((wait) => Math.max(0, Math.ceil(Number(wait))));
  }

  async settle(reservationId: ReservationId, actual: ActualUsage): Promise<string[]> {
    return (await this.run(settle, [reservationId.value, JSON.stringify(actual)])) as string[];
  }

  async refund(reservationId: ReservationId, leaseLapsed: boolean): Promise<void> {
    await this.run(refund, [reservationId.value, leaseLapsed ? '1' : '0']);
  }

  async listLapsed(limit: number): Promise<{ reservationId: ReservationId; keys: string[] }[]> {
    const flat = (await this.run(lapsed, [limit])) as string[];
    const out: { reservationId: ReservationId; keys: string[] }[] = [];
    for (let index = 0; index < flat.length; index += 2) {
      out.push({
        reservationId: ReservationId.from(flat[index]!),
        keys: Object.keys(JSON.parse(flat[index + 1]!) as object),
      });
    }
    return out;
  }

  async openKeys(reservationId: ReservationId): Promise<string[] | null> {
    const [taken, settledAt] = await this.redis.hmget(
      redisKeys(this.config.prefix).rl('reservation', reservationId.value),
      'taken',
      'settled_at',
    );
    if (!taken || settledAt) return null;
    return Object.keys(JSON.parse(taken) as object);
  }

  async renew(reservationId: ReservationId): Promise<void> {
    await this.run(renew, [reservationId.value, this.config.leaseMs]);
  }

  async pruneSettled(): Promise<number> {
    return 0;
  }

  async openReservations(): Promise<number> {
    return this.redis.zcard(redisKeys(this.config.prefix).rl('lease'));
  }

  async level(resourceKey: string): Promise<KeyLevel> {
    const [tat, inUse, now] = (await this.run(level, [resourceKey])) as [string, string, string];
    return {
      state: inUse === '' ? null : { tat: tat === '' ? null : Number(tat), inUse: Number(inUse) },
      nowMs: Number(now),
    };
  }

  private run(script: LuaScript, args: readonly (string | number)[]): Promise<unknown> {
    return script.run(this.redis, [redisKeys(this.config.prefix).state.slot], [this.config.prefix, ...args]);
  }
}

/**
 * One take as the script reads it: its policed costs, in the order
 * `book` in gcra.ts walks them, so a refusal names the same key it would.
 */
function request(input: TakeInput, policies: ReadonlyMap<string, KeyPolicy>) {
  const costs = input.costs
    .filter((entry) => policies.has(entry.resourceKey))
    .sort((a, b) => a.resourceKey.localeCompare(b.resourceKey))
    .map((entry) => [entry.resourceKey, entry.cost] as const);
  return {
    id: input.reservationId.value,
    tenant: input.tenantId.value,
    surface: input.surface,
    costs,
  };
}

function policiesJson(policies: ReadonlyMap<string, KeyPolicy>): string {
  return JSON.stringify(
    Object.fromEntries(
      [...policies].map(([key, policy]) => [
        key,
        [policy.capacity, emissionMs(policy), policy.returnsOnRelease ? 1 : 0, policy.horizonMs],
      ]),
    ),
  );
}

function verdictOf(
  [outcome, key, wait, takenJson, cost, capacity]: VerdictReply,
  input: TakeInput,
): TakeVerdict | Queued {
  const taken: KeyCost[] = Object.entries(JSON.parse(takenJson) as Record<string, string>).map(
    ([resourceKey, value]) => ({ resourceKey, cost: Number(value) }),
  );
  const waitMs = Math.max(0, Math.ceil(Number(wait)));
  switch (outcome) {
    case 'replayed':
      return {
        outcome: TakeOutcome.Granted,
        reservationId: input.reservationId,
        waitMs,
        taken,
        replayed: true,
      };
    case 'queued':
      return { outcome: TakeOutcome.Queued, resourceKey: key };
    case 'unpoliced':
      return {
        outcome: TakeOutcome.Granted,
        reservationId: input.reservationId,
        waitMs: 0,
        taken: [],
        replayed: false,
      };
    case 'granted':
      return {
        outcome: TakeOutcome.Granted,
        reservationId: input.reservationId,
        waitMs,
        taken,
        replayed: false,
      };
    case 'impossible':
      return {
        outcome: TakeOutcome.Impossible,
        resourceKey: key,
        cost: Number(cost),
        capacity: Number(capacity),
      };
    case 'throttled':
      // Floored at one tick, as the SQL's: a wait of 0 ms is a hot loop.
      return {
        outcome: TakeOutcome.Throttled,
        retryAfterMs: Math.max(1, waitMs),
        resourceKey: key,
      };
    default:
      throw new Error(`The rate-limit take answered "${outcome}".`);
  }
}

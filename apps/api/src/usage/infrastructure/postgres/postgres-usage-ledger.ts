import { Inject, Injectable } from '@nestjs/common';
import type { CredentialSource, UsageSummary } from '@junction/shared/v1';
import { type AnyColumn, and, eq, gte, lt, sql } from 'drizzle-orm';
import { UNIT_OF_WORK, type UnitOfWork } from '../../../database/unit-of-work.js';
import { summarize, type UsageEntry, type UsageLedger } from '../../../harness/application/usage.js';
import { usageRecord, usageRollup, usageRollupProgress } from './schema.js';

/** `usage_record`, one row per paid model call. `attempt_id` holds the frame attempt that made it. */
@Injectable()
export class PostgresUsageLedger implements UsageLedger {
  constructor(@Inject(UNIT_OF_WORK) private readonly uow: UnitOfWork) {}

  async record(entry: UsageEntry): Promise<void> {
    await this.uow.queryable
      .insert(usageRecord)
      .values({
        attemptId: entry.id,
        tenantId: entry.tenantId,
        modelId: entry.modelId,
        provider: entry.provider,
        credentialSource: entry.credentialSource,
        inputTokens: entry.usage.inputTokens,
        outputTokens: entry.usage.outputTokens,
        reasoningTokens: entry.usage.reasoningTokens,
        cacheReadInputTokens: entry.usage.cacheReadInputTokens,
        cacheWriteInputTokens: entry.usage.cacheWriteInputTokens,
        costMicros: entry.costMicros,
      })
      .onConflictDoNothing();
  }

  /**
   * Adds every day that ended more than ROLL_AFTER_MS ago and is not rolled
   * up yet to `usage_rollup`, and moves the watermark past it, in one
   * statement: a crash leaves both or neither. The watermark's row is locked
   * for it, so a second sweeper waits and then finds nothing left to do.
   * Returns the rollup rows written.
   */
  async rollUp(now: Date): Promise<number> {
    const cut = startOfUtcDay(new Date(now.getTime() - ROLL_AFTER_MS)).toISOString();
    await this.uow.queryable.execute(sql`INSERT INTO usage_rollup_progress (id, rolled_through) VALUES (true, 'epoch') ON CONFLICT DO NOTHING`);
    const result = await this.uow.queryable.execute<{ rolled: string }>(sql`
      WITH progress AS (
        SELECT rolled_through FROM usage_rollup_progress WHERE rolled_through < ${cut}::timestamptz FOR UPDATE
      ), rolled AS (
        INSERT INTO usage_rollup (
          tenant_id, day, model_id, provider, credential_source, calls,
          input_tokens, output_tokens, reasoning_tokens, cache_read_input_tokens, cache_write_input_tokens, cost_micros
        )
        SELECT r.tenant_id, (r.recorded_at AT TIME ZONE 'UTC')::date, r.model_id, r.provider, r.credential_source, count(*),
               sum(r.input_tokens), sum(r.output_tokens), sum(r.reasoning_tokens),
               sum(r.cache_read_input_tokens), sum(r.cache_write_input_tokens), sum(r.cost_micros)
        FROM usage_record r, progress p
        WHERE r.recorded_at >= p.rolled_through AND r.recorded_at < ${cut}::timestamptz
        GROUP BY 1, 2, 3, 4, 5
        ON CONFLICT (tenant_id, day, model_id, provider, credential_source) DO UPDATE SET
          calls = usage_rollup.calls + EXCLUDED.calls,
          input_tokens = usage_rollup.input_tokens + EXCLUDED.input_tokens,
          output_tokens = usage_rollup.output_tokens + EXCLUDED.output_tokens,
          reasoning_tokens = usage_rollup.reasoning_tokens + EXCLUDED.reasoning_tokens,
          cache_read_input_tokens = usage_rollup.cache_read_input_tokens + EXCLUDED.cache_read_input_tokens,
          cache_write_input_tokens = usage_rollup.cache_write_input_tokens + EXCLUDED.cache_write_input_tokens,
          cost_micros = usage_rollup.cost_micros + EXCLUDED.cost_micros
        RETURNING 1
      )
      UPDATE usage_rollup_progress SET rolled_through = ${cut}::timestamptz
      WHERE id AND EXISTS (SELECT 1 FROM progress)
      RETURNING (SELECT count(*) FROM rolled)::text AS rolled
    `);
    return Number(result.rows[0]?.rolled ?? 0);
  }

  /**
   * Whole UTC days the rollup has are read from it; the part days at either
   * end, and everything past the watermark, from the raw rows. Raw rows are
   * never deleted, so a roll landing between the two reads changes nothing.
   */
  async summary(tenantId: string, from: Date, to: Date): Promise<UsageSummary> {
    const [progress] = await this.uow.queryable.select({ rolledThrough: usageRollupProgress.rolledThrough }).from(usageRollupProgress);
    const rolledThrough = progress?.rolledThrough ?? new Date(0);
    const firstDay = startOfUtcDay(new Date(from.getTime() + DAY_MS - 1));
    const endDay = startOfUtcDay(to < rolledThrough ? to : rolledThrough);
    if (endDay <= firstDay) return summarize(from, to, await this.raw(tenantId, from, to));
    return summarize(from, to, [
      ...(await this.raw(tenantId, from, firstDay)),
      ...(await this.rolledUp(tenantId, firstDay, endDay)),
      ...(await this.raw(tenantId, endDay, to)),
    ]);
  }

  private async rolledUp(tenantId: string, firstDay: Date, endDay: Date) {
    const sum = (column: AnyColumn) => sql<number>`coalesce(sum(${column}), 0)::bigint`.mapWith(Number);
    const groups = await this.uow.queryable
      .select({
        modelId: usageRollup.modelId,
        provider: usageRollup.provider,
        credentialSource: usageRollup.credentialSource,
        calls: sum(usageRollup.calls),
        inputTokens: sum(usageRollup.inputTokens),
        outputTokens: sum(usageRollup.outputTokens),
        reasoningTokens: sum(usageRollup.reasoningTokens),
        cacheReadInputTokens: sum(usageRollup.cacheReadInputTokens),
        cacheWriteInputTokens: sum(usageRollup.cacheWriteInputTokens),
        costMicros: sum(usageRollup.costMicros),
      })
      .from(usageRollup)
      .where(and(eq(usageRollup.tenantId, tenantId), gte(usageRollup.day, utcDate(firstDay)), lt(usageRollup.day, utcDate(endDay))))
      .groupBy(usageRollup.modelId, usageRollup.provider, usageRollup.credentialSource);
    return groups.map(counted);
  }

  /** Grouped in Postgres by model and payer, over `(tenant_id, recorded_at)`. */
  private async raw(tenantId: string, from: Date, to: Date) {
    if (from >= to) return [];
    const sum = (column: AnyColumn) => sql<number>`coalesce(sum(${column}), 0)::bigint`.mapWith(Number);
    const groups = await this.uow.queryable
      .select({
        modelId: usageRecord.modelId,
        provider: usageRecord.provider,
        credentialSource: usageRecord.credentialSource,
        calls: sql<number>`count(*)::int`.mapWith(Number),
        inputTokens: sum(usageRecord.inputTokens),
        outputTokens: sum(usageRecord.outputTokens),
        reasoningTokens: sum(usageRecord.reasoningTokens),
        cacheReadInputTokens: sum(usageRecord.cacheReadInputTokens),
        cacheWriteInputTokens: sum(usageRecord.cacheWriteInputTokens),
        costMicros: sum(usageRecord.costMicros),
      })
      .from(usageRecord)
      .where(and(eq(usageRecord.tenantId, tenantId), gte(usageRecord.recordedAt, from), lt(usageRecord.recordedAt, to)))
      .groupBy(usageRecord.modelId, usageRecord.provider, usageRecord.credentialSource);
    return groups.map(counted);
  }
}

/** Days are rolled up this long after they end: `recorded_at` is an insert's `now()`, and an insert can commit a little after it. */
const ROLL_AFTER_MS = 60 * 60_000;
const DAY_MS = 86_400_000;

function startOfUtcDay(at: Date): Date {
  return new Date(Math.floor(at.getTime() / DAY_MS) * DAY_MS);
}

function utcDate(day: Date): string {
  return day.toISOString().slice(0, 10);
}

function counted(group: {
  modelId: string;
  provider: string;
  credentialSource: string;
  calls: number;
  costMicros: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadInputTokens: number;
  cacheWriteInputTokens: number;
}) {
  return {
    modelId: group.modelId,
    provider: group.provider,
    credentialSource: group.credentialSource as CredentialSource,
    calls: group.calls,
    costMicros: group.costMicros,
    usage: {
      inputTokens: group.inputTokens,
      outputTokens: group.outputTokens,
      reasoningTokens: group.reasoningTokens,
      cacheReadInputTokens: group.cacheReadInputTokens,
      cacheWriteInputTokens: group.cacheWriteInputTokens,
    },
  };
}

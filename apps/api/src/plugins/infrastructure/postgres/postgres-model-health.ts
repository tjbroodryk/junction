import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { UNIT_OF_WORK, type UnitOfWork } from '../../../database/unit-of-work.js';
import type { ModelHealth } from '../../application/model-health.js';

/** `model_health`: one row per model key, counted in one statement so concurrent failures all land. */
@Injectable()
export class PostgresModelHealth implements ModelHealth {
  constructor(@Inject(UNIT_OF_WORK) private readonly uow: UnitOfWork) {}

  async isOpen(key: string, now: Date): Promise<boolean> {
    const result = await this.uow.queryable.execute(sql`SELECT 1 FROM model_health WHERE key = ${key} AND open_until > ${now}`);
    return result.rows.length > 0;
  }

  async recordOutage(key: string, now: Date, breaker: { failures: number; windowMs: number; cooldownMs: number }): Promise<void> {
    const windowStart = new Date(now.getTime() - breaker.windowMs);
    const openUntil = new Date(now.getTime() + breaker.cooldownMs);
    await this.uow.queryable.execute(sql`
      INSERT INTO model_health (key, failures, window_started_at, open_until)
      VALUES (${key}, 1, ${now}, ${breaker.failures <= 1 ? openUntil : null})
      ON CONFLICT (key) DO UPDATE SET
        failures = CASE WHEN model_health.window_started_at < ${windowStart} THEN 1 ELSE model_health.failures + 1 END,
        window_started_at = CASE WHEN model_health.window_started_at < ${windowStart} THEN ${now} ELSE model_health.window_started_at END,
        open_until = CASE
          WHEN (CASE WHEN model_health.window_started_at < ${windowStart} THEN 1 ELSE model_health.failures + 1 END) >= ${breaker.failures}
          THEN ${openUntil} ELSE model_health.open_until END`);
  }
}

import type { ModelHealth } from '../../application/model-health.js';

export class MemoryModelHealth implements ModelHealth {
  readonly rows = new Map<string, { failures: number; windowStartedAt: number; openUntil: number | null }>();

  async isOpen(key: string, now: Date): Promise<boolean> {
    const row = this.rows.get(key);
    return row?.openUntil !== null && row?.openUntil !== undefined && row.openUntil > now.getTime();
  }

  async recordOutage(key: string, now: Date, breaker: { failures: number; windowMs: number; cooldownMs: number }): Promise<void> {
    const at = now.getTime();
    const row = this.rows.get(key);
    const fresh = !row || at - row.windowStartedAt > breaker.windowMs;
    const failures = fresh ? 1 : row.failures + 1;
    this.rows.set(key, {
      failures,
      windowStartedAt: fresh ? at : row.windowStartedAt,
      openUntil: failures >= breaker.failures ? at + breaker.cooldownMs : (row?.openUntil ?? null),
    });
  }
}

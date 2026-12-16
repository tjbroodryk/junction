import type { UsageSummary } from '@junction/shared/v1';
import { summarize, type UsageEntry, type UsageLedger } from '../../application/usage.js';

export class MemoryUsageLedger implements UsageLedger {
  readonly entries = new Map<string, UsageEntry & { recordedAt: Date }>();

  constructor(private readonly now: () => Date = () => new Date()) {}

  async record(entry: UsageEntry): Promise<void> {
    if (!this.entries.has(entry.id)) this.entries.set(entry.id, { ...entry, recordedAt: this.now() });
  }

  async summary(tenantId: string, from: Date, to: Date): Promise<UsageSummary> {
    const rows = [...this.entries.values()].filter((row) => row.tenantId === tenantId && row.recordedAt >= from && row.recordedAt < to);
    return summarize(from, to, rows.map((row) => ({ ...row, calls: 1 })));
  }

  /** Sums raw rows, so there is nothing to fold. */
  async rollUp(): Promise<number> {
    return 0;
  }
}

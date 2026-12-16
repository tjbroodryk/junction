import { Inject, Injectable } from '@nestjs/common';
import type { UsageSummary } from '@junction/shared/v1';
import { USAGE_LEDGER, type UsageLedger } from '../../harness/application/usage.js';
import { InvariantViolation } from '../../kernel/index.js';

const DAY_MS = 86_400_000;

/** What a tenant's model calls used and cost over a window; the last 30 days unless it says. */
@Injectable()
export class UsageReports {
  constructor(@Inject(USAGE_LEDGER) private readonly ledger: UsageLedger) {}

  summary(tenantId: string, window: { from?: Date; to?: Date }): Promise<UsageSummary> {
    const end = window.to ?? new Date();
    const start = window.from ?? new Date(end.getTime() - 30 * DAY_MS);
    if (start >= end) throw new InvariantViolation('`from` must be before `to`.');
    return this.ledger.summary(tenantId, start, end);
  }
}

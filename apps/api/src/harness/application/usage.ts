import type { CredentialSource, ModelInfo, UsageSummary } from '@junction/shared/v1';
import type { CatalogModel } from './model-catalog.js';
import type { ModelUsage } from './ports.js';

/** One model call that was paid for. A cache hit calls nothing and is not one. */
export interface UsageEntry {
  /** The frame attempt that made the call: a retry is a new call, and costs again. */
  id: string;
  tenantId: string;
  modelId: string;
  provider: string;
  credentialSource: CredentialSource;
  usage: ModelUsage;
  /** At the model's price when the call was made, never recomputed. */
  costMicros: number;
}

/** The usage ledger: what each tenant's model calls used, and what they cost. */
export interface UsageLedger {
  /** Once per id: recording the same attempt twice changes nothing. */
  record(entry: UsageEntry): Promise<void>;
  summary(tenantId: string, from: Date, to: Date): Promise<UsageSummary>;
  /** Folds finished days into per-day totals, so `summary` reads days rather than calls. A ledger that sums raw rows has nothing to do. */
  rollUp(now: Date): Promise<number>;
}

export const USAGE_LEDGER = Symbol('UsageLedger');

/** Prices a finished call by the model it was made to, and records it. */
export async function recordModelCall(
  ledger: UsageLedger,
  model: CatalogModel,
  call: { id: string; tenantId: string; modelId: string; credentialSource: CredentialSource; usage: ModelUsage },
): Promise<void> {
  await ledger.record({
    ...call,
    provider: model.provider,
    costMicros: model.synthetic ? 0 : costMicros(model, call.usage),
  });
}

/** Integer micros, because this is money summed over many rows. */
export function costMicros(
  model: Pick<ModelInfo, 'inputCostPerMTok' | 'outputCostPerMTok' | 'longPrompt'>,
  usage: Pick<ModelUsage, 'inputTokens' | 'outputTokens'>,
): number {
  // The whole call is priced at the long-prompt rate once the prompt passes the threshold, as the provider bills it.
  const price = model.longPrompt && usage.inputTokens > model.longPrompt.aboveInputTokens ? model.longPrompt : model;
  return Math.round(usage.inputTokens * price.inputCostPerMTok + usage.outputTokens * price.outputCostPerMTok);
}

type Counted = Pick<UsageEntry, 'modelId' | 'provider' | 'credentialSource' | 'usage' | 'costMicros'> & { calls: number };

/** Totals, and the same per model and credential source. Rows may be single calls or groups of them. */
export function summarize(from: Date, to: Date, rows: Counted[]): UsageSummary {
  const empty = () => ({ inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheReadInputTokens: 0, cacheWriteInputTokens: 0 });
  const add = (into: ModelUsage, usage: ModelUsage) => {
    for (const field of Object.keys(into) as (keyof ModelUsage)[]) into[field] += usage[field];
  };
  const total = { from: from.toISOString(), to: to.toISOString(), calls: 0, usage: empty(), costMicros: 0, byModel: [] as UsageSummary['byModel'] };
  const groups = new Map<string, UsageSummary['byModel'][number]>();
  for (const row of rows) {
    total.calls += row.calls;
    total.costMicros += row.costMicros;
    add(total.usage, row.usage);
    const id = `${row.modelId}\u0000${row.credentialSource}`;
    let group = groups.get(id);
    if (!group) {
      group = { modelId: row.modelId, provider: row.provider as UsageSummary['byModel'][number]['provider'], credentialSource: row.credentialSource, calls: 0, usage: empty(), costMicros: 0 };
      groups.set(id, group);
    }
    group.calls += row.calls;
    group.costMicros += row.costMicros;
    add(group.usage, row.usage);
  }
  total.byModel = [...groups.values()].sort((a, b) => b.costMicros - a.costMicros || a.modelId.localeCompare(b.modelId));
  return total;
}

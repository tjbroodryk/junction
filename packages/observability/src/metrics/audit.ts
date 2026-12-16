import { HistogramMetric, type AnyMetric } from './metric.js';
import { METRIC_PREFIX } from './registry.js';

/**
 * The naming rules, as a function rather than as a reviewer's memory.
 *
 * These used to live inside one service's test file, which worked exactly as
 * long as there was one catalogue. There are now several — the core one below,
 * and one per app that spreads it in — and a rule enforced in one of them is a
 * rule that is not enforced. So the rules move here and each catalogue gets a
 * four-line test that calls this.
 *
 * What is checked, and why each one is worth failing a build over:
 *
 * - **The prefix.** A metric without it is invisible to every dashboard query
 *   and every alert, which are all written against `junction_*`.
 * - **The unit suffix.** `_seconds`, `_bytes`, `_total` for a counter. A
 *   duration called `..._ms` silently breaks every `histogram_quantile` panel
 *   that assumes base units.
 * - **Help text that is a sentence.** It is what a stranger reads in Grafana
 *   at 3am, and "requests" is not an explanation.
 * - **`outcome` last on a duration histogram.** Every `observe`-style helper
 *   supplies it, so a histogram that does not declare it throws at runtime the
 *   first time something fails rather than the first time something is slow.
 * - **Bucket sanity.** Ascending and non-empty; a set out of order makes
 *   prom-client's cumulative buckets meaningless.
 */
export function metricNamingViolations(catalogue: Record<string, AnyMetric>): string[] {
  const problems: string[] = [];
  const seen = new Map<string, string>();

  for (const [key, metric] of Object.entries(catalogue)) {
    const { name, help, labels } = metric.declaration;

    const owner = seen.get(name);
    if (owner) problems.push(`${name} is declared by both ${owner} and ${key}.`);
    seen.set(name, key);

    if (!name.startsWith(METRIC_PREFIX)) {
      problems.push(`${key}: "${name}" does not start with "${METRIC_PREFIX}".`);
    }

    if (help.trim().length < 12 || !help.trim().endsWith('.')) {
      problems.push(`${key}: help should be a sentence ending in a full stop — got "${help}".`);
    }

    if (new Set(labels).size !== labels.length) {
      problems.push(`${key}: duplicate label names.`);
    }

    for (const label of labels) {
      if (!/^[a-z][a-z0-9_]*$/.test(label)) {
        problems.push(`${key}: label "${label}" is not lower_snake_case.`);
      }
    }

    if (metric instanceof HistogramMetric) {
      problems.push(...histogramViolations(key, name, labels, metric));
      continue;
    }

    // A counter is the only kind that takes `_total`, and it always does.
    const isCounter = metric.constructor.name === 'CounterMetric';
    if (isCounter && !name.endsWith('_total')) {
      problems.push(`${key}: a counter must end in "_total" — got "${name}".`);
    }
    if (!isCounter && name.endsWith('_total')) {
      problems.push(`${key}: "_total" is reserved for counters.`);
    }
  }

  return problems;
}

function histogramViolations(
  key: string,
  name: string,
  labels: readonly string[],
  metric: HistogramMetric<readonly string[]>,
): string[] {
  const problems: string[] = [];

  if (!UNIT_SUFFIX.test(name)) {
    problems.push(`${key}: a histogram must end in its unit (_seconds or _bytes) — got "${name}".`);
  }

  if (name.endsWith('_seconds') && labels.at(-1) !== 'outcome') {
    problems.push(
      `${key}: a duration histogram must declare "outcome" last — every timing helper supplies it.`,
    );
  }

  const buckets = metric.buckets;
  if (buckets.length === 0) {
    problems.push(`${key}: no buckets.`);
  } else if (buckets.some((bound, index) => index > 0 && bound <= (buckets[index - 1] as number))) {
    problems.push(`${key}: buckets must ascend.`);
  }

  return problems;
}

const UNIT_SUFFIX = /_(seconds|bytes)$/;

/**
 * Throws with every violation at once rather than the first.
 *
 * All of them, because fixing a catalogue one failed assertion at a time is
 * the sort of loop that makes people stop adding metrics.
 */
export function auditCatalogue(catalogue: Record<string, AnyMetric>): void {
  const problems = metricNamingViolations(catalogue);
  if (problems.length > 0) {
    throw new Error(`Metric catalogue violations:\n  ${problems.join('\n  ')}`);
  }
}

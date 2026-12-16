import type { ModelCallPayload, ModelCallResolution } from '@junction/shared/v1';

export type { ModelCallPayload, ModelCallResolution };

const FINISH_REASONS = ['stop', 'length', 'content-filter', 'tool-calls', 'error', 'other'];

function count(value: unknown): boolean {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/** Every problem with a `model_call` resolution, as `field: message`. */
export function modelCallResolutionProblems(resolution: Record<string, unknown>): string[] {
  switch (resolution.outcome) {
    case 'success': {
      const problems: string[] = [];
      if (!FINISH_REASONS.includes(String(resolution.finishReason))) {
        problems.push(`finishReason: one of ${FINISH_REASONS.join(', ')}`);
      }
      const usage = resolution.usage as Record<string, unknown> | null | undefined;
      if (!usage || typeof usage !== 'object' || !count(usage.inputTokens) || !count(usage.outputTokens)) {
        problems.push('usage: `{ inputTokens, outputTokens }`, as the provider counted them');
      }
      return problems;
    }
    case 'error':
      return typeof resolution.errorText === 'string' && resolution.errorText !== '' ? [] : ['errorText: what went wrong'];
    default:
      return ['outcome: "success" or "error"'];
  }
}

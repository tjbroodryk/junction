import type { ContextPlugin, TurnContext, TurnContextRequest } from '@junction/shared/v1';
import { turnContextProblems } from '@junction/workflow';
import { ErrorKinds, HarnessError } from '../../harness/domain/errors.js';
import { signCallback } from '../../kernel/index.js';
import { Metrics } from '../../observability/metrics.js';
import type { TurnContextFetcher } from '../application/turn-context-fetcher.js';


/** An answer bigger than this is a caller bug, not a block. */
export const MAX_ANSWER_BYTES = 512 * 1024;
const DEFAULT_TIMEOUT_MS = 2_000;
/** How long one turn's answer is reused by the steps that ask for the same turn: routing, the compaction check, the turn itself. */
const MEMO_MS = 15_000;
const MEMO_MAX = 10_000;


/**
 * POSTs a turn's request to the plugin's endpoint, signed, with a short
 * timeout, and checks what comes back. Memory only: an answer is kept for
 * a few seconds, keyed by plugin, run and turn, so the steps that ask for
 * one turn make one request; a retry after that, or another pod, asks
 * again and gets a fresher block, which is what a per-turn block means.
 * Nothing here is written anywhere.
 */
export class ContextCallbackClient implements TurnContextFetcher {
  private readonly memo = new Map<string, { until: number; value: Promise<TurnContext> }>();

  constructor(
    private readonly secrets: Record<string, string>,
    private readonly options: { fetch?: typeof fetch; now?: () => number; memoMs?: number } = {},
  ) {}

  async fetch(plugin: ContextPlugin & { name: string }, request: TurnContextRequest, signal?: AbortSignal): Promise<TurnContext> {
    const now = this.now();
    const key = `${plugin.name}:${request.runId}:${request.turn}`;
    const held = this.memo.get(key);
    if (held && held.until > now) return held.value;
    const value = this.post(plugin, request, signal);
    if (this.memo.size >= MEMO_MAX) {
      const oldest = this.memo.keys().next().value;
      if (oldest !== undefined) this.memo.delete(oldest);
    }
    this.memo.set(key, { until: now + (this.options.memoMs ?? MEMO_MS), value });
    // A failure is not an answer to share; the next asker tries again.
    value.catch(() => this.memo.delete(key));
    return value;
  }

  private async post(plugin: ContextPlugin & { name: string }, request: TurnContextRequest, signal?: AbortSignal): Promise<TurnContext> {
    const secret = this.secrets[plugin.name];
    if (!secret) throw HarnessError.terminal(ErrorKinds.ContextInvalid, `The context plugin "${plugin.name}" has no secret in this install's config.`);
    const body = JSON.stringify(request);
    const started = this.now();
    const t = Math.floor(started / 1_000);
    const timeoutMs = plugin.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const timeout = AbortSignal.timeout(timeoutMs);
    const abort = signal ? AbortSignal.any([signal, timeout]) : timeout;

    let response: Response;
    try {
      response = await (this.options.fetch ?? fetch)(plugin.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-junction-signature': `t=${t},v1=${signCallback(secret, t, body)}` },
        body,
        signal: abort,
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      this.observe(plugin, started, 'failed');
      const why = timeout.aborted ? `did not answer within ${timeoutMs}ms` : `could not be reached (${error instanceof Error ? error.message : String(error)})`;
      throw HarnessError.retryable(ErrorKinds.ContextUnavailable, `The context plugin "${plugin.name}" ${why}.`, { cause: error });
    }

    if (response.status >= 500 || response.status === 429) {
      this.observe(plugin, started, 'failed');
      throw HarnessError.retryable(ErrorKinds.ContextUnavailable, `The context plugin "${plugin.name}" answered ${response.status}.`);
    }
    if (!response.ok) {
      this.observe(plugin, started, 'invalid');
      throw HarnessError.terminal(
        ErrorKinds.ContextInvalid,
        `The context plugin "${plugin.name}" refused the request with ${response.status}; check that it verifies the signature with the plugin's secret.`,
      );
    }

    const text = await response.text();
    if (text.length > MAX_ANSWER_BYTES) {
      this.observe(plugin, started, 'invalid');
      throw HarnessError.terminal(ErrorKinds.ContextInvalid, `The context plugin "${plugin.name}" answered with ${text.length} bytes; the most a turn takes is ${MAX_ANSWER_BYTES}.`);
    }
    let parsed: unknown = {};
    if (text.trim() !== '') {
      try {
        parsed = JSON.parse(text);
      } catch {
        this.observe(plugin, started, 'invalid');
        throw HarnessError.terminal(ErrorKinds.ContextInvalid, `The context plugin "${plugin.name}" did not answer with JSON.`);
      }
    }
    if (parsed === null) parsed = {};
    const problems = turnContextProblems(parsed, '', { tools: true });
    if (problems.length > 0) {
      this.observe(plugin, started, 'invalid');
      throw HarnessError.terminal(
        ErrorKinds.ContextInvalid,
        `The context plugin "${plugin.name}" answered with something a turn cannot take: ${problems.map((problem) => `${problem.path || '/'} ${problem.message}`).join('; ')}.`,
      );
    }
    const answer = parsed as TurnContext;
    const empty = !answer.system && !answer.before?.length && !answer.after?.length && !answer.tools?.length;
    this.observe(plugin, started, empty ? 'empty' : 'ok');
    return answer;
  }

  private observe(plugin: { name: string }, started: number, outcome: 'ok' | 'empty' | 'failed' | 'invalid'): void {
    Metrics.ContextCallbacks.observe({ plugin: plugin.name, outcome }, (this.now() - started) / 1_000);
  }

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }
}

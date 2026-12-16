import { COMPACTION_STRATEGIES, type CompactionPolicy, type CompactionSetting, type CompactionStrategy, type UIMessage } from '@junction/shared/v1';

/** The platform's policy, used when neither the run nor the tenant has one. */
export const PLATFORM_COMPACTION: CompactionPolicy = { strategy: 'summarize', contextFraction: 0.8, keepRecent: 6 };

/** The tenant's stored policy that applies when a definition names none. */
export const DEFAULT_POLICY_NAME = 'default';

const DEFAULT_SUMMARY_TOKENS = 2_000;

/** Prompt characters per token, for estimates. Rough, and the same everywhere it is used. */
export const CHARS_PER_TOKEN = 3.5;

export function estimateTokens(prompt: unknown): number {
  return Math.ceil(JSON.stringify(prompt).length / CHARS_PER_TOKEN);
}

/**
 * A policy as a run carries it: every field filled in, and `maxTokens` the
 * trigger worked out against the run's model, so the orchestrator needs nothing
 * but the definition to decide.
 */
export interface ResolvedCompaction extends CompactionPolicy {
  maxTokens: number;
  keepRecent: number;
}

/** The policy a run resolved to, or null: compaction off, or a setting not yet resolved. */
export function resolvedPolicy(setting: CompactionSetting | undefined): ResolvedCompaction | null {
  if (setting === undefined || setting === 'off' || setting.kind !== 'policy') return null;
  const { policy } = setting;
  return typeof policy.maxTokens === 'number' && typeof policy.keepRecent === 'number' ? (policy as ResolvedCompaction) : null;
}

/** A tenant's compaction policy as stored, under its name. */
export interface CompactionPolicyRecord {
  name: string;
  policy: CompactionPolicy;
  updatedAt: Date;
}

const POLICY_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** Why `name` cannot name a stored compaction policy, or null when it can. */
export function compactionPolicyNameProblem(name: string): string | null {
  return POLICY_NAME.test(name) ? null : `"${name}" is not a usable policy name: lower case letters, digits, - and _, up to 64.`;
}

export function compactionProblems(policy: unknown): string[] {
  if (typeof policy !== 'object' || policy === null || Array.isArray(policy)) return ['a compaction policy must be an object'];
  const { strategy, contextFraction, maxTokens, keepRecent, model, instructions, maxSummaryTokens } = policy as Record<string, unknown>;
  const problems: string[] = [];
  if (!(COMPACTION_STRATEGIES as readonly unknown[]).includes(strategy)) {
    problems.push(`strategy must be one of ${COMPACTION_STRATEGIES.join(', ')}`);
  }
  if (contextFraction !== undefined && (typeof contextFraction !== 'number' || !(contextFraction > 0 && contextFraction <= 1))) {
    problems.push('contextFraction must be a number above 0 and at most 1');
  }
  for (const [field, value] of [['maxTokens', maxTokens], ['maxSummaryTokens', maxSummaryTokens]] as const) {
    if (value !== undefined && (!Number.isInteger(value) || (value as number) < 1)) problems.push(`${field} must be a whole number of at least 1`);
  }
  if (keepRecent !== undefined && (!Number.isInteger(keepRecent) || (keepRecent as number) < 0)) {
    problems.push('keepRecent must be a whole number of at least 0');
  }
  if (model !== undefined && (typeof model !== 'string' || model.length === 0)) problems.push('model must be a model id');
  if (instructions !== undefined && typeof instructions !== 'string') problems.push('instructions must be text');
  return problems;
}

/** Defaults filled in, and the trigger set to whichever of the two limits the model reaches first. */
export function resolveCompaction(policy: CompactionPolicy, contextWindow: number): ResolvedCompaction {
  const fromFraction = Math.floor(contextWindow * (policy.contextFraction ?? PLATFORM_COMPACTION.contextFraction ?? 0.8));
  return {
    ...policy,
    keepRecent: policy.keepRecent ?? PLATFORM_COMPACTION.keepRecent ?? 6,
    maxTokens: Math.min(policy.maxTokens ?? Number.POSITIVE_INFINITY, fromFraction),
    ...(policy.strategy === 'summarize' ? { maxSummaryTokens: policy.maxSummaryTokens ?? DEFAULT_SUMMARY_TOKENS } : {}),
  };
}

// ── the transcript the model sees ──────────────────────────────────────────

/** What a compaction marker message records. */
export interface CompactionMarker {
  strategy: CompactionStrategy;
  /** The first message kept verbatim; everything before it in the model's view was compacted. */
  keptFromId: string;
  compactedCount: number;
  tokensBefore: number;
  summary?: string;
}

/**
 * The hidden message a compaction leaves in the transcript. A `system`
 * message, hidden, so a UI can show "earlier messages were summarized" or
 * nothing at all; it never reaches a model as itself.
 */
export function compactionMessage(id: string, marker: CompactionMarker): UIMessage {
  return {
    id,
    role: 'system',
    parts: [{ type: 'text', text: describe(marker) }],
    metadata: { hidden: true, compaction: marker },
  } as UIMessage;
}

export function markerOf(message: UIMessage): CompactionMarker | null {
  const marker = (message.metadata as { compaction?: CompactionMarker } | undefined)?.compaction;
  return marker && typeof marker.keptFromId === 'string' ? marker : null;
}

/**
 * A marker that replaces everything before the message it kept, so
 * rendering from that message on gives the same view as rendering from the
 * start: any other marker keeps from within what was read and acts alike in
 * both, or keeps from before it and changes nothing this one doesn't
 * replace. Holds while the marker applies, which its kept message being
 * live ensures. What lets a transcript skip reading the rest.
 */
export function isCut(message: UIMessage): boolean {
  const strategy = markerOf(message)?.strategy;
  return strategy === 'summarize' || strategy === 'truncate';
}

/**
 * The messages a model is sent, from the stored transcript.
 *
 * Markers are applied in order as they are met, each to the view built so
 * far, so a second summary (written from a view that already began with the
 * first) replaces both. A marker whose kept message is not in the view is
 * ignored rather than guessed at.
 */
export function renderForModel(messages: readonly UIMessage[]): UIMessage[] {
  let view: UIMessage[] = [];
  for (const message of messages) {
    const marker = markerOf(message);
    if (!marker) {
      view.push(message);
      continue;
    }
    const kept = view.findIndex((candidate) => candidate.id === marker.keptFromId);
    if (kept === -1) continue;
    const recent = view.slice(kept);
    switch (marker.strategy) {
      case 'summarize':
      case 'truncate':
        view = [{ id: message.id, role: 'user', parts: [{ type: 'text', text: describe(marker) }] } as UIMessage, ...recent];
        break;
      case 'clear_tool_results':
        view = [...view.slice(0, kept).map(clearToolOutputs), ...recent];
        break;
    }
  }
  return view;
}

/**
 * Where to cut: everything before the last `keepRecent` messages, or nothing
 * worth cutting. The newest message always stays, since it is what the turn
 * answers.
 */
export function cutFor(view: readonly UIMessage[], keepRecent: number): { older: UIMessage[]; keptFrom: UIMessage } | null {
  const at = view.length - Math.max(1, keepRecent);
  const keptFrom = view[at];
  if (at < 1 || !keptFrom) return null;
  return { older: view.slice(0, at), keptFrom };
}

/**
 * The older messages as text for a summarizer: what was said, and what each
 * tool was called with and returned, clipped. A summary needs the gist of a
 * 50 kB tool result, not the result.
 */
export function digest(messages: readonly UIMessage[]): string {
  return messages
    .map((message) => {
      const lines = message.parts.flatMap((part) => {
        const typed = part as { type: string; text?: string; toolName?: string; input?: unknown; output?: unknown; errorText?: string; state?: string };
        if (typed.type === 'text' && typed.text) return [typed.text];
        if (typed.type.startsWith('tool-') || typed.type === 'dynamic-tool') {
          const name = typed.toolName ?? typed.type.slice('tool-'.length);
          const result = typed.errorText ? `error: ${typed.errorText}` : typed.output === undefined ? 'no result' : clip(JSON.stringify(typed.output), 400);
          return [`[called ${name}(${clip(JSON.stringify(typed.input ?? {}), 200)}) → ${result}]`];
        }
        return [];
      });
      return lines.length > 0 ? `${message.role}: ${lines.join('\n')}` : null;
    })
    .filter((line): line is string => line !== null)
    .join('\n\n');
}

export const SUMMARIZER_SYSTEM = [
  'You are compacting a conversation between a user and an AI assistant so that it can continue within a limited context window.',
  'Write a summary the assistant can carry on from without the original messages.',
  'Keep the user’s goals and constraints, decisions made, facts and results established (including from tool calls: names, ids, numbers, paths), work in progress, and what is still to do.',
  'Drop pleasantries and repetition. Use short sections headed Goal, Progress, Key facts and Open items.',
].join(' ');

const CLEARED = '[tool output cleared to save context]';

function clearToolOutputs(message: UIMessage): UIMessage {
  if (message.role !== 'assistant') return message;
  const parts = message.parts.map((part) => {
    const typed = part as { type: string; output?: unknown };
    const isTool = typed.type.startsWith('tool-') || typed.type === 'dynamic-tool';
    return isTool && typed.output !== undefined ? ({ ...part, output: CLEARED } as typeof part) : part;
  });
  return { ...message, parts };
}

function describe(marker: CompactionMarker): string {
  switch (marker.strategy) {
    case 'summarize':
      return `Summary of the conversation before this point:\n\n${marker.summary ?? ''}`;
    case 'truncate':
      return `[${marker.compactedCount} earlier messages were removed to fit the context window.]`;
    case 'clear_tool_results':
      return `[Tool outputs in ${marker.compactedCount} earlier messages were cleared to fit the context window.]`;
  }
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

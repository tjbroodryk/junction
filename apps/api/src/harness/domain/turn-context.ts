import type { TurnContext, UIMessage } from '@junction/shared/v1';
import { estimateTokens } from './compaction.js';

export type { TurnContext };

/**
 * The block a turn is sent beside the transcript, spliced into the rendered
 * view: `before` ahead of the newest user message (which inside an agent
 * loop is the same message turn after turn, so a block that changes between
 * turns invalidates the provider's cache from there, not from the top),
 * `after` last, where the model reads last. Ids are replaced with ones no
 * stored message can have. The view has had its compactions applied, so a
 * summary never sees the block.
 */
export function spliceContext(view: readonly UIMessage[], context: TurnContext | undefined, tag: string): UIMessage[] {
  if (!context) return [...view];
  const own = (message: UIMessage, n: number): UIMessage => ({ ...message, id: `msg_ctx_${tag}_${n + 1}` });
  const before = (context.before ?? []).map(own);
  const after = (context.after ?? []).map((message, n) => own(message, before.length + n));
  if (before.length === 0 && after.length === 0) return [...view];
  let lastUser = -1;
  for (let i = view.length - 1; i >= 0; i -= 1) {
    if (view[i]?.role === 'user') {
      lastUser = i;
      break;
    }
  }
  const spliced = lastUser === -1 ? [...view, ...before] : [...view.slice(0, lastUser), ...before, ...view.slice(lastUser)];
  return [...spliced, ...after];
}

/** The system prompt with the block's addition after it. */
export function systemWith(system: string | undefined, context: TurnContext | undefined): string | undefined {
  const addition = context?.system?.trim();
  if (!addition) return system;
  return system ? `${system}\n\n${addition}` : addition;
}

/** Two blocks as one: `first`'s system and messages ahead of `second`'s. */
export function mergeContext(first: TurnContext | undefined, second: TurnContext | undefined): TurnContext | undefined {
  if (!first) return second;
  if (!second) return first;
  const system = [first.system, second.system].filter((text): text is string => typeof text === 'string' && text.trim() !== '').join('\n\n');
  const tools = [...(first.tools ?? []), ...(second.tools ?? [])];
  return {
    ...(system ? { system } : {}),
    before: [...(first.before ?? []), ...(second.before ?? [])],
    after: [...(first.after ?? []), ...(second.after ?? [])],
    ...(tools.length > 0 ? { tools } : {}),
  };
}

/** How much the block adds to a prompt, by the same estimate the prompt gets. */
export function contextTokens(context: TurnContext | undefined): number {
  if (!context) return 0;
  return estimateTokens({ system: context.system ?? null, before: context.before ?? [], after: context.after ?? [], tools: context.tools ?? [] });
}

/** Whether there is anything in it. */
export function hasContext(context: TurnContext | undefined): boolean {
  return Boolean(context && ((context.system && context.system.trim() !== '') || context.before?.length || context.after?.length || context.tools?.length));
}

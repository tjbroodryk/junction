import { createHash } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { ContextPlugin, DirectToolDefinition, ResolvedPlugin, TurnContextRequest, UIMessage } from '@junction/shared/v1';
import { TURN_CONTEXT_FETCHER, type TurnContextFetcher } from '../../plugins/application/turn-context-fetcher.js';
import { Metrics } from '../../observability/metrics.js';
import { ErrorKinds, HarnessError } from '../domain/errors.js';
import type { Frame } from '../domain/frame.js';
import type { TurnContextRecord } from '../domain/llm.js';
import type { Run } from '../domain/run.js';
import { contextTokens, hasContext, mergeContext, spliceContext, systemWith, type TurnContext } from '../domain/turn-context.js';
import type { ModelToolSchema } from './ports.js';

/** What a step gives to have its turn's context resolved. */
export interface TurnContextAsk {
  run: Run;
  frame: Frame;
  /** The turn this is for: routing and the compaction check ask for the turn ahead of them. */
  turn: number;
  input: {
    conversationId?: string;
    system?: string;
    model: string;
    tools: ModelToolSchema[];
    context?: TurnContext;
    plugins?: ResolvedPlugin[];
  };
  /** The rendered transcript the block goes into. */
  view: readonly UIMessage[];
  /** Makes the block's message ids: the frame and attempt. */
  tag: string;
  signal?: AbortSignal;
}

/** A turn's prompt with its context in: what is sent, and what the llm-cache key is made of. */
export interface ResolvedTurnContext {
  messages: UIMessage[];
  system?: string;
  tools: ModelToolSchema[];
  /** The callback's tools, whole, for the turn to record the ones the model calls. */
  contextTools: DirectToolDefinition[];
  /** The callback's block left out, unless its plugin says `cacheKey: include`. */
  keyed: { messages: UIMessage[]; system?: string };
  record?: TurnContextRecord;
}

/** The turn a frame key names: `turn:3`, `turn:3:extract`, `turn:3:route` and `turn:3:compact` are all 3. */
export function turnOf(frame: Pick<Frame, 'key'>): number {
  const match = /^turn:(\d+)/.exec(frame.key);
  return match ? Number(match[1]) : 0;
}

export function contextPluginOf(plugins: readonly ResolvedPlugin[] | undefined): (ContextPlugin & { name: string }) | null {
  const plugin = plugins?.find((candidate) => candidate.kind === 'context');
  return plugin?.kind === 'context' ? plugin : null;
}

/**
 * What a turn is sent beside the transcript: the definition's own block, and
 * the one its `context` plugin's endpoint answers with for this turn, spliced
 * into the rendered view. Shared by the turn, the routing step and the
 * compaction check, so all three measure the prompt the model gets.
 */
@Injectable()
export class TurnContexts {
  private readonly logger = new Logger(TurnContexts.name);

  constructor(@Inject(TURN_CONTEXT_FETCHER) private readonly fetcher: TurnContextFetcher) {}

  async resolve(ask: TurnContextAsk): Promise<ResolvedTurnContext> {
    const plugin = contextPluginOf(ask.input.plugins);
    const own = ask.input.context;
    let fetched: TurnContext | undefined;
    let skipped = false;
    let ms: number | undefined;

    if (plugin) {
      const started = Date.now();
      try {
        fetched = await this.fetcher.fetch(plugin, requestFor(ask, plugin), ask.signal);
        ms = Date.now() - started;
      } catch (error) {
        if (ask.signal?.aborted || plugin.onError !== 'skip' || !(error instanceof HarnessError)) throw error;
        this.logger.warn(`run ${ask.run.id} ${ask.frame.key}: going on without the "${plugin.name}" context: ${error.message}`);
        skipped = true;
      }
      if (fetched) {
        const taken = new Set(ask.input.tools.map((tool) => tool.name));
        const clash = fetched.tools?.find((tool) => taken.has(tool.name));
        if (clash) {
          throw HarnessError.terminal(ErrorKinds.ContextInvalid, `The "${plugin.name}" context offers a tool named "${clash.name}", which the definition has already.`);
        }
        Metrics.ContextTokens.observe({ plugin: plugin.name }, contextTokens(fetched));
      }
    }

    const merged = mergeContext(own, fetched);
    const messages = spliceContext(ask.view, merged, ask.tag);
    const system = systemWith(ask.input.system, merged);
    const contextTools = fetched?.tools ?? [];
    const tools = [...ask.input.tools, ...contextTools.map(schemaOf)];
    const keyed =
      fetched && plugin?.cacheKey !== 'include' ? { messages: spliceContext(ask.view, own, ask.tag), system: systemWith(ask.input.system, own) } : { messages, system };

    const source = skipped ? 'skipped' : hasContext(fetched) ? (hasContext(own) ? 'both' : 'callback') : hasContext(own) ? 'definition' : null;
    const record: TurnContextRecord | undefined = source
      ? {
          source,
          messages: (merged?.before?.length ?? 0) + (merged?.after?.length ?? 0),
          tokens: contextTokens(merged),
          hash: createHash('sha256').update(JSON.stringify(merged ?? null)).digest('hex').slice(0, 16),
          ...(ms !== undefined ? { ms } : {}),
        }
      : undefined;
    return { messages, system, tools, contextTools, keyed, ...(record ? { record } : {}) };
  }
}

function schemaOf(tool: DirectToolDefinition): ModelToolSchema {
  return { name: tool.name, ...(tool.description ? { description: tool.description } : {}), inputSchema: tool.inputSchema };
}

function requestFor(ask: TurnContextAsk, plugin: ContextPlugin): TurnContextRequest {
  const { run, frame, input } = ask;
  const send = plugin.send?.messages ?? 'all';
  const messages = send === 'none' ? undefined : send === 'all' ? [...ask.view] : ask.view.slice(-send.recent);
  return {
    tenantId: run.tenantId,
    runId: run.id,
    rootRunId: run.rootRunId,
    conversationId: run.conversationId ?? null,
    process: { kind: run.processKind, name: run.processName },
    turn: ask.turn,
    attempt: frame.attempt,
    model: input.model,
    ...(input.system !== undefined ? { system: input.system } : {}),
    tools: input.tools.map((tool) => tool.name),
    metadata: run.metadata ?? {},
    ...(messages ? { messages } : {}),
  };
}

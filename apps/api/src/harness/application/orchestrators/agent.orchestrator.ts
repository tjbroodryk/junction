import type { AgentDefinition, RetryPolicy } from '@junction/shared/v1';
import { attemptsFor } from '../../../plugins/domain/fallback.js';
import { ErrorKinds } from '../../domain/errors.js';
import { DEFAULT_RETRY } from '../../domain/retry.js';
import { FrameKeys } from '../../domain/frame.js';
import { validate } from '../../domain/json.js';
import type { LlmStepInput, LlmStepOutput, RouteDecision } from '../../domain/llm.js';
import type { RouteStepInput } from '../executors/route.executor.js';
import { toolDescription, toolInputSchema } from '../../domain/tools.js';
import {
  failed,
  frameFor,
  interruptsFor,
  needsAttempt,
  StepKinds,
  type Orchestrator,
  type Plan,
  type RunState,
} from '../../domain/orchestrator.js';
import type { DispatchStepInput } from '../executors/dispatch.executor.js';
import type { CompactStepInput } from '../executors/compact.executor.js';
import type { DeliverStepInput, DeliverStepOutput } from '../executors/deliver.executor.js';
import { FROM_INBOX } from '../../domain/run.js';
import { estimateTokens, resolvedPolicy } from '../../domain/compaction.js';
import { mergeContext } from '../../domain/turn-context.js';

const DEFAULT_MAX_TURNS = 50;

/**
 * The model decides: the agent loop as a plan over recorded turns.
 *
 * Read the last model turn. Tool calls → make sure they were dispatched, then
 * wait for every one of them to be resolved, then take another turn. Stop →
 * finish, producing structured output if asked. Anything else the model says
 * is a failure. The loop has no state of its own: the turn number is the
 * count of recorded turns, so a plan recomputed on another pod after a crash
 * lands on exactly the step this one would have.
 */
export class AgentOrchestrator implements Orchestrator {
  plan(state: RunState): Plan {
    const definition = state.run.definition as AgentDefinition;
    if (definition.compact === 'now') return this.compactNow(state, definition);
    const maxTurns = definition.maxTurns ?? DEFAULT_MAX_TURNS;

    const turns = state.frames.filter((frame) => frame.kind === StepKinds.llm).sort((a, b) => a.seq - b.seq);
    const turnNo = turns.length;
    const last = turns[turnNo - 1];

    if (!last) return this.turn(state, definition, 1);

    switch (last.status) {
      case 'running':
        return { type: 'wait' };
      case 'retry_wait':
      case 'resource_wait':
        return needsAttempt(last, state) ? this.turn(state, definition, turnNo) : { type: 'wait' };
      case 'failed':
        return { type: 'fail', error: last.error ?? { kind: ErrorKinds.Unknown, message: 'turn failed', terminal: true } };
      case 'cancelled':
        return { type: 'wait' };
      default:
        break;
    }

    const output = last.output as LlmStepOutput;

    switch (output.finishReason) {
      case 'tool-calls': {
        const dispatchKey = FrameKeys.dispatch(turnNo);
        const dispatch = frameFor(state, dispatchKey);
        if (!dispatch || needsAttempt(dispatch, state)) {
          const input: DispatchStepInput = { turn: turnNo, toolCalls: output.toolCalls, ...(output.context?.tools?.length ? { tools: output.context.tools } : {}) };
          return { type: 'execute', steps: [{ key: dispatchKey, kind: StepKinds.dispatch, input, retry: definition.retry }] };
        }
        if (dispatch.status === 'failed') {
          return { type: 'fail', error: dispatch.error ?? { kind: ErrorKinds.Unknown, message: 'dispatch failed', terminal: true } };
        }
        if (dispatch.status !== 'completed') return { type: 'wait' };

        const open = interruptsFor(state, dispatch.id).filter((interrupt) => interrupt.status === 'open');
        if (open.length > 0) return { type: 'wait' };

        if (turnNo >= maxTurns) {
          return failed(ErrorKinds.MaxTurns, `The agent used all ${maxTurns} turns without finishing.`);
        }
        return this.turn(state, definition, turnNo + 1);
      }

      case 'stop': {
        // Steered in during the last turn: answered by this run, with one
        // more. Once delivered it is the next turn's delivery that says so.
        const steered = state.run.inboxSeq > deliveredUpTo(state) || frameFor(state, FrameKeys.deliver(turnNo + 1)) !== undefined;
        if (steered && turnNo < maxTurns) return this.turn(state, definition, turnNo + 1);
        if (definition.outputSchema) {
          if (output.structured !== undefined) {
            return { type: 'complete', output: this.completion(state, output, turnNo, output.structured) };
          }
          // The model's answer may already be the JSON asked for. Reusing it
          // costs nothing; a second extraction call can drift from what the
          // agent actually said.
          const reused = parseIfValid(output.text, definition.outputSchema);
          if (reused !== undefined) {
            return { type: 'complete', output: this.completion(state, output, turnNo, reused) };
          }
          const extractKey = FrameKeys.extract(turnNo);
          const extract = frameFor(state, extractKey);
          if (!extract || needsAttempt(extract, state)) {
            return { type: 'execute', steps: [{ key: extractKey, kind: StepKinds.extract, input: this.extractInput(state, definition), retry: retryFor(definition) }] };
          }
          if (extract.status === 'failed') {
            return { type: 'fail', error: extract.error ?? { kind: ErrorKinds.OutputInvalid, message: 'extraction failed', terminal: true } };
          }
          if (extract.status !== 'completed') return { type: 'wait' };
          const extracted = extract.output as LlmStepOutput;
          return { type: 'complete', output: this.completion(state, output, turnNo, extracted.structured) };
        }
        return { type: 'complete', output: this.completion(state, output, turnNo) };
      }

      case 'length':
        return failed(ErrorKinds.ResponseTooLong, `The model ran out of output tokens on turn ${turnNo}.`);
      case 'content-filter':
        return failed(ErrorKinds.ContentFilter, `The provider refused turn ${turnNo} on content grounds.`);
      default:
        return failed(ErrorKinds.ModelError, `The model ended turn ${turnNo} with "${output.finishReason}".`);
    }
  }

  private turn(state: RunState, definition: AgentDefinition, n: number): Plan {
    const delivering = this.delivery(state, n);
    if (delivering) return delivering;
    const compacting = this.compaction(state, definition, n);
    if (compacting) return compacting;
    const routing = this.routing(state, definition, n);
    if (routing?.kind === 'plan') return routing.plan;

    const plugins = definition.resolvedPlugins ?? [];
    const input: LlmStepInput = {
      conversationId: state.run.conversationId ?? undefined,
      system: definition.system,
      model: routing?.model ?? definition.model,
      tools: toolSchemas(definition),
      settings: definition.settings,
      ...(definition.context ? { context: definition.context } : {}),
      ...(plugins.length > 0 ? { plugins } : {}),
    };
    // Single-pass structured output: ask for the shape on every turn and let
    // the model answer with either tool calls or the final JSON. The orchestrator
    // reuses the JSON when the turn stops, and falls back to an extract pass
    // when it does not validate.
    if (definition.outputSchema && toolSchemas(definition).length === 0) {
      input.outputSchema = definition.outputSchema;
    }
    return { type: 'execute', steps: [{ key: FrameKeys.turn(n), kind: StepKinds.llm, input, retry: retryFor(definition) }] };
  }

  /**
   * A `deliver` step ahead of turn `n`, when messages sent to the
   * conversation are this run's and not yet in it: steered in while it went,
   * or, for a run started from the inbox, everything waiting when it
   * started. The run's row says how far they go and its `deliver` frames
   * how far they got, both in the state already read. Only ahead of a turn
   * not yet taken: one that lands after a turn starts waits for the next.
   * A delivery out of retries fails the run, as a dispatch does: what was
   * sent stays waiting for the next run.
   */
  private delivery(state: RunState, n: number): Plan | null {
    const conversationId = state.run.conversationId;
    if (!conversationId || frameFor(state, FrameKeys.turn(n))) return null;
    const key = FrameKeys.deliver(n);
    const frame = frameFor(state, key);
    if (frame?.status === 'completed') return null;
    if (frame?.status === 'failed') return { type: 'fail', error: frame.error ?? { kind: ErrorKinds.Unknown, message: 'delivering messages failed', terminal: true } };
    if (frame && !needsAttempt(frame, state)) return { type: 'wait' };
    if (!frame && state.run.inboxSeq <= deliveredUpTo(state)) return null;
    const input: DeliverStepInput = { conversationId, upToSeq: state.run.inboxSeq, all: n === 1 && state.run.metadata[FROM_INBOX] === true };
    return { type: 'execute', steps: [{ key, kind: StepKinds.deliver, input }] };
  }

  /**
   * The routing plugin's choice for turn `n`, as a step of its own before
   * the turn: the turn's resource claims are for the model it will call, so
   * the choice has to be made, and recorded, before they are taken. A route
   * step never fails a run; at worst it keeps the definition's model.
   */
  private routing(state: RunState, definition: AgentDefinition, n: number): { kind: 'plan'; plan: Plan } | { kind: 'model'; model: string } | null {
    const plugin = definition.resolvedPlugins?.find((candidate) => candidate.kind === 'routing');
    if (plugin?.kind !== 'routing') return null;
    const key = FrameKeys.route(n);
    const frame = frameFor(state, key);
    if (!frame || needsAttempt(frame, state)) {
      const input: RouteStepInput = {
        conversationId: state.run.conversationId ?? undefined,
        system: definition.system,
        model: definition.model,
        tools: toolSchemas(definition),
        outputSchema: definition.outputSchema !== undefined,
        ...(definition.context ? { context: definition.context } : {}),
        ...(definition.resolvedPlugins?.length ? { plugins: definition.resolvedPlugins } : {}),
        plugin,
      };
      return { kind: 'plan', plan: { type: 'execute', steps: [{ key, kind: StepKinds.route, input, retry: { maxAttempts: 1 } }] } };
    }
    if (frame.status === 'completed') return { kind: 'model', model: (frame.output as RouteDecision).to };
    if (frame.status === 'failed') return { kind: 'model', model: definition.model };
    return { kind: 'plan', plan: { type: 'wait' } };
  }

  /**
   * An `agent.compact` step before a turn whose prompt may pass the run's policy.
   *
   * The orchestrator cannot see the transcript, so it estimates: the previous
   * turn's prompt and answer as the provider counted them, plus the tool
   * results that came back since, which are in the interrupts. Before a
   * run's first turn there is nothing to go on (a chat turn may be continuing
   * a long conversation), so it always checks. The step measures the prompt
   * itself and does nothing under the trigger. A compaction that fails does
   * not stop the turn: the prompt may still fit, and if not, the turn fails
   * on its own terms.
   */
  private compaction(state: RunState, definition: AgentDefinition, n: number): Plan | null {
    const policy = resolvedPolicy(definition.compaction);
    const conversationId = state.run.conversationId;
    if (!policy || !conversationId) return null;

    const key = FrameKeys.compact(n);
    const frame = frameFor(state, key);
    if (frame?.status === 'completed' || frame?.status === 'failed') return null;
    if (frame && !needsAttempt(frame, state)) return { type: 'wait' };
    if (!frame && estimatedPrompt(state, n) < policy.maxTokens) return null;

    const input: CompactStepInput = {
      conversationId,
      policy,
      model: definition.model,
      system: definition.system,
      tools: toolSchemas(definition),
      ...(definition.context ? { context: definition.context } : {}),
      ...(definition.resolvedPlugins?.length ? { plugins: definition.resolvedPlugins } : {}),
    };
    return { type: 'execute', steps: [{ key, kind: StepKinds.compact, input, retry: definition.retry }] };
  }

  /**
   * `compact: 'now'`: one forced `agent.compact` step, then done, with its output
   * as the run's. The summary is a model call like any other: claimed,
   * metered, retried, cancellable.
   */
  private compactNow(state: RunState, definition: AgentDefinition): Plan {
    const policy = resolvedPolicy(definition.compaction);
    const conversationId = state.run.conversationId;
    if (!policy || !conversationId) {
      return failed(ErrorKinds.CompactionUnavailable, 'Compacting now needs a conversation and a compaction policy.');
    }
    const key = FrameKeys.compactNow();
    const frame = frameFor(state, key);
    if (!frame || needsAttempt(frame, state)) {
      const input: CompactStepInput = { conversationId, policy, model: definition.model, system: definition.system, force: true };
      return { type: 'execute', steps: [{ key, kind: StepKinds.compact, input, retry: definition.retry }] };
    }
    if (frame.status === 'failed') {
      return { type: 'fail', error: frame.error ?? { kind: ErrorKinds.Unknown, message: 'compaction failed', terminal: true } };
    }
    if (frame.status !== 'completed') return { type: 'wait' };
    return { type: 'complete', output: frame.output };
  }

  /**
   * The extract pass: the conversation, asked for the JSON. On the
   * `structured-output` plugin's model when the run opted into one, which
   * is how a model that cannot follow a schema still gets a structured
   * answer. Routing does not apply: the plugin, or the turn's model, chose.
   */
  private extractInput(state: RunState, definition: AgentDefinition): LlmStepInput {
    const plugins = definition.resolvedPlugins ?? [];
    const delegate = plugins.find((plugin) => plugin.kind === 'structured-output');
    const kept = plugins.filter((plugin) => plugin.kind === 'fallback' || plugin.kind === 'cache');
    // The definition's context, then the instruction, so it is the last thing read.
    const context = mergeContext(definition.context, {
      after: [{ id: 'extract', role: 'user', parts: [{ type: 'text', text: 'Prepare the finalized JSON response for the user in the specified format.' }] }],
    });
    return {
      conversationId: state.run.conversationId ?? undefined,
      ...(context ? { context } : {}),
      system: definition.system,
      model: delegate?.kind === 'structured-output' ? delegate.model : definition.model,
      tools: [],
      settings: definition.settings,
      outputSchema: definition.outputSchema,
      hidden: true,
      ...(kept.length > 0 ? { plugins: kept } : {}),
    };
  }

  private completion(state: RunState, last: LlmStepOutput, turns: number, structured?: unknown) {
    return {
      conversationId: state.run.conversationId,
      messageId: last.messageId,
      position: last.position,
      text: last.text,
      ...(structured !== undefined ? { structured } : {}),
      turns,
      finishReason: last.finishReason,
    };
  }
}

/**
 * Turn `n`'s prompt, in tokens, as near as the run's own state can tell:
 * what the provider counted for the previous turn, its answer, and every
 * tool result since. Infinite before the first turn: unknown, so check.
 */
function estimatedPrompt(state: RunState, n: number): number {
  const previous = frameFor(state, FrameKeys.turn(n - 1));
  const usage = (previous?.output as LlmStepOutput | null | undefined)?.usage;
  if (!previous || !usage) return Number.POSITIVE_INFINITY;
  const dispatch = frameFor(state, FrameKeys.dispatch(n - 1));
  const results = dispatch ? interruptsFor(state, dispatch.id).map((interrupt) => interrupt.resolution ?? null) : [];
  const delivered = (frameFor(state, FrameKeys.deliver(n))?.output as DeliverStepOutput | null | undefined)?.tokens ?? 0;
  return usage.inputTokens + usage.cacheReadInputTokens + usage.cacheWriteInputTokens + usage.outputTokens + estimateTokens(results) + delivered;
}

/** How far the run's `deliver` steps have taken its conversation's inbox, by seq. */
export function deliveredUpTo(state: Pick<RunState, 'frames'>): number {
  let upTo = 0;
  for (const frame of state.frames) {
    if (frame.kind === StepKinds.deliver && frame.status === 'completed') upTo = Math.max(upTo, (frame.output as DeliverStepOutput).upToSeq);
  }
  return upTo;
}

/** A model call's retry policy, with room for the whole fallback chain when the run opted into one. */
function retryFor(definition: AgentDefinition): RetryPolicy | undefined {
  const fallback = definition.resolvedPlugins?.find((plugin) => plugin.kind === 'fallback');
  if (fallback?.kind !== 'fallback') return definition.retry;
  const needed = attemptsFor(fallback);
  const asked = definition.retry?.maxAttempts ?? DEFAULT_RETRY.maxAttempts;
  return { ...definition.retry, maxAttempts: Math.max(asked, needed) };
}

/** Every kind of tool looks the same to the model: a name, a description, an input schema. */
export function toolSchemas(definition: AgentDefinition): LlmStepInput['tools'] {
  return (definition.tools ?? []).map((tool) => ({
    name: tool.name,
    description: toolDescription(tool),
    inputSchema: toolInputSchema(tool),
  }));
}

/** The text as JSON, when it parses and satisfies the schema. */
export function parseIfValid(text: string, schema: Record<string, unknown>): unknown {
  const trimmed = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  if (trimmed.length === 0) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  // Primitive shapes are wrapped as `{ output }` on the way to the provider.
  const candidate =
    parsed && typeof parsed === 'object' && !Array.isArray(parsed) && 'output' in (parsed as object) && schema.type !== 'object'
      ? (parsed as { output: unknown }).output
      : parsed;
  return validate(schema, candidate).length === 0 ? candidate : undefined;
}

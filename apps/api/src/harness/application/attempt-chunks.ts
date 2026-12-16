import { Inject, Injectable } from '@nestjs/common';
import { getStaticToolName, isDataUIPart, isDynamicToolUIPart, isStaticToolUIPart, type ProviderMetadata, type UIMessage, type UIMessageChunk } from 'ai';
import type { Frame } from '../domain/frame.js';
import type { LlmStepOutput } from '../domain/llm.js';
import type { Run } from '../domain/run.js';
import { TRANSCRIPT_STORE, type TranscriptStore } from './ports.js';
import { STREAM_LOG, type LoggedChunk, type StreamLog } from './stream-log.js';

/** A model turn as a reader names it: one attempt, under its frame and run. */
export interface AttemptRef {
  run: Run;
  frame: Frame;
  attemptId: string;
}

/**
 * A model turn's chunks, wherever they are now.
 *
 * While the stream log has the turn, they are what streamed. Once retention
 * has dropped it (only ever a finished run's turn), they are rebuilt from
 * what the turn left behind: its assistant message in the transcript, or for
 * a run with no conversation, its output. A reader cannot tell the two
 * apart except that a rebuilt turn arrives in a handful of chunks rather than
 * as it streamed; its seqs are stable, so a `Last-Event-ID` into one resumes.
 */
@Injectable()
export class AttemptChunks {
  constructor(
    @Inject(STREAM_LOG) private readonly log: StreamLog,
    @Inject(TRANSCRIPT_STORE) private readonly transcript: TranscriptStore,
  ) {}

  async read(turn: AttemptRef, afterSeq: number): Promise<LoggedChunk[]> {
    const logged = await this.log.read(turn.attemptId, afterSeq);
    if (logged) return logged;
    return (await this.rebuilt(turn)).filter((entry) => entry.seq > afterSeq);
  }

  /** Each turn's last seq, by attempt id, logged or rebuilt. A turn with nothing yet is left out. */
  async lastSeqs(turns: AttemptRef[]): Promise<Map<string, number>> {
    const found = await this.log.lastSeqs(turns.map((turn) => turn.attemptId));
    for (const turn of turns) {
      if (found.has(turn.attemptId)) continue;
      const last = (await this.rebuilt(turn)).at(-1);
      if (last) found.set(turn.attemptId, last.seq);
    }
    return found;
  }

  private async rebuilt(turn: AttemptRef): Promise<LoggedChunk[]> {
    const output = turn.frame.output as LlmStepOutput | null;
    // A turn not finished has written nothing yet, not had it pruned.
    if (output?.attemptId !== turn.attemptId) return [];
    const stored = turn.run.conversationId ? await this.transcript.message(turn.run.conversationId, output.messageId) : null;
    const message: UIMessage = stored?.message ?? {
      id: output.messageId,
      role: 'assistant',
      parts: [
        ...(output.text ? [{ type: 'text' as const, text: output.text }] : []),
        ...output.toolCalls.map((call) => ({ type: 'dynamic-tool' as const, toolName: call.toolName, toolCallId: call.toolCallId, state: 'input-available' as const, input: call.input })),
      ],
    };
    return chunksOf(message, output.finishReason).map((chunk, index) => ({ seq: index + 1, chunk }));
  }
}

/** A part's provider metadata, kept where it has some: a reasoning signature is one. */
function metaOf(part: { providerMetadata?: ProviderMetadata }): { providerMetadata?: ProviderMetadata } {
  return part.providerMetadata ? { providerMetadata: part.providerMetadata } : {};
}

/**
 * The chunks a model turn would have streamed to build `message`: what the
 * model said, not what came after (tool outputs are the caller's or a tool's,
 * and readers send those from the interrupts).
 */
export function chunksOf(message: UIMessage, finishReason: LlmStepOutput['finishReason']): UIMessageChunk[] {
  const chunks: UIMessageChunk[] = [{ type: 'start', messageId: message.id }, { type: 'start-step' }];
  for (const [index, part] of message.parts.entries()) {
    const id = `r${index}`;
    if (part.type === 'text') {
      chunks.push({ type: 'text-start', id, ...metaOf(part) }, { type: 'text-delta', id, delta: part.text }, { type: 'text-end', id });
    } else if (part.type === 'reasoning') {
      chunks.push({ type: 'reasoning-start', id, ...metaOf(part) }, { type: 'reasoning-delta', id, delta: part.text }, { type: 'reasoning-end', id });
    } else if (isDynamicToolUIPart(part)) {
      chunks.push({ type: 'tool-input-available', toolCallId: part.toolCallId, toolName: part.toolName, input: part.input, dynamic: true });
    } else if (isStaticToolUIPart(part)) {
      chunks.push({ type: 'tool-input-available', toolCallId: part.toolCallId, toolName: getStaticToolName(part), input: part.input });
    } else if (part.type === 'source-url') {
      chunks.push({ type: 'source-url', sourceId: part.sourceId, url: part.url, ...(part.title ? { title: part.title } : {}), ...metaOf(part) });
    } else if (part.type === 'source-document') {
      chunks.push({ type: 'source-document', sourceId: part.sourceId, mediaType: part.mediaType, title: part.title, ...(part.filename ? { filename: part.filename } : {}), ...metaOf(part) });
    } else if (part.type === 'file') {
      chunks.push({ type: 'file', url: part.url, mediaType: part.mediaType, ...metaOf(part) });
    } else if (isDataUIPart(part)) {
      chunks.push({ type: part.type, ...(part.id ? { id: part.id } : {}), data: part.data } as UIMessageChunk);
    }
  }
  chunks.push({ type: 'finish-step' }, { type: 'finish', finishReason });
  return chunks;
}

import { Inject, Injectable } from '@nestjs/common';
import { MODEL_CALL_CHUNKS_MAX, type ModelCallChunksBody, type ModelCallChunksResult } from '@junction/shared/v1';
import type { UIMessageChunk } from 'ai';
import { ConflictingState, InvariantViolation } from '../../kernel/index.js';
import { InterruptService } from './interrupt.service.js';
import { STREAM_LOG, type StreamLog } from './stream-log.js';

/** The caller's side of a `model_call`: the answer's chunks, kept under the interrupt for the step to read. */
@Injectable()
export class ModelCalls {
  constructor(
    private readonly interrupts: InterruptService,
    @Inject(STREAM_LOG) private readonly log: StreamLog,
  ) {}

  /** Appends a batch. One sent again, or overlapping the last, adds only what is new. */
  async append(tenantId: string, id: string, body: ModelCallChunksBody): Promise<ModelCallChunksResult> {
    if (!body || !Array.isArray(body.chunks) || body.chunks.length === 0 || body.chunks.length > MODEL_CALL_CHUNKS_MAX) {
      throw new InvariantViolation(`\`chunks\` is one to ${MODEL_CALL_CHUNKS_MAX} UI message chunks.`);
    }
    if (body.chunks.some((chunk) => !chunk || typeof chunk !== 'object' || typeof chunk.type !== 'string')) {
      throw new InvariantViolation('Each chunk is an AI SDK UI message chunk: an object with a `type`.');
    }
    if (body.seq !== undefined && !(Number.isInteger(body.seq) && body.seq >= 1)) {
      throw new InvariantViolation('`seq` is the first chunk\'s place in the stream: a whole number from 1.');
    }
    const call = await this.interrupts.get(tenantId, id);
    if (call.kind !== 'model_call') {
      throw new ConflictingState(`Chunks are for a model_call interrupt; this one is a ${call.kind}.`);
    }
    const last = (await this.log.lastSeqs([id])).get(id) ?? 0;
    if (call.status !== 'open') {
      return { applied: false, lastSeq: last };
    }
    const first = body.seq ?? last + 1;
    if (first > last + 1) {
      throw new InvariantViolation(`\`seq\` ${first} leaves a gap: the last chunk held is ${last}.`);
    }
    const fresh = body.chunks.map((chunk, index) => ({ seq: first + index, chunk: chunk as UIMessageChunk })).filter((entry) => entry.seq > last);
    if (fresh.length > 0) {
      await this.log.append(id, call.runId, fresh);
    }
    return { applied: true, lastSeq: Math.max(last, first + body.chunks.length - 1) };
  }
}

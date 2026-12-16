import { Inject, Injectable } from '@nestjs/common';
import { EVENT_PUBLISHER, type EventPublisher } from '../../../event-bus/application/event-bus.js';
import { estimateTokens } from '../../domain/compaction.js';
import { StepKinds, type Step, type StepContext, type StepExecutor, type StepOutcome } from '../../domain/orchestrator.js';
import { inboxEvent } from '../events.js';
import { CONVERSATION_INBOX, TRANSCRIPT_STORE, type ConversationInbox, type TranscriptStore } from '../ports.js';

export interface DeliverStepInput {
  conversationId: string;
  /** The highest seq this delivery takes: the run's `inboxSeq` as it was planned. */
  upToSeq: number;
  /** Queued messages too, not only steered ones: a run's first turn, when it started from the inbox. */
  all: boolean;
}

export interface DeliverStepOutput {
  upToSeq: number;
  delivered: number;
  /** Roughly what they add to the prompt, for the compaction estimate. */
  tokens: number;
}

/**
 * Messages sent to the conversation, put into it ahead of a turn. Claimed
 * first, then appended under their own ids, so an attempt that died in
 * between finds what it claimed and appends it once.
 */
@Injectable()
export class DeliverExecutor implements StepExecutor {
  readonly kind = StepKinds.deliver;

  constructor(
    @Inject(CONVERSATION_INBOX) private readonly inbox: ConversationInbox,
    @Inject(TRANSCRIPT_STORE) private readonly transcript: TranscriptStore,
    @Inject(EVENT_PUBLISHER) private readonly events: EventPublisher,
  ) {}

  async execute(step: Step, { run, frame }: StepContext): Promise<StepOutcome> {
    const input = step.input as DeliverStepInput;
    const claimed = await this.inbox.claim(input.conversationId, frame.id, input.upToSeq, input.all);
    const messages = claimed.map((sent) => sent.message);
    if (messages.length > 0) {
      await this.transcript.appendMessages(run.tenantId, input.conversationId, messages);
      await this.events.publish([inboxEvent(run, claimed, true)]);
    }
    const output: DeliverStepOutput = { upToSeq: input.upToSeq, delivered: messages.length, tokens: messages.length > 0 ? estimateTokens(messages) : 0 };
    return { output };
  }
}

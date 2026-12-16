import { Inject, Injectable } from '@nestjs/common';
import type { ProcessDefinition, UIMessage } from '@junction/shared/v1';
import { UNIT_OF_WORK, type UnitOfWork } from '../../database/unit-of-work.js';
import { EVENT_PUBLISHER, type EventPublisher } from '../../event-bus/application/event-bus.js';
import { ConflictingState, InvariantViolation, NotFound, newIdValue } from '../../kernel/index.js';
import type { Run, RunStatus } from '../domain/run.js';
import { stableSuffix } from '../domain/tools.js';
import { inboxEvent } from './events.js';
import {
  CONTINUATION_SCHEDULER,
  CONVERSATION_INBOX,
  HARNESS_STORE,
  INBOX_MODES,
  TRANSCRIPT_STORE,
  type ContinuationScheduler,
  type ConversationInbox,
  type HarnessStore,
  type InboxMessage,
  type InboxMode,
  type TranscriptStore,
} from './ports.js';
import { RunService } from './run.service.js';

export interface SendInput {
  tenantId: string;
  conversationId: string;
  /** A user message. Its `id`, when it has one, is the one it keeps in the transcript. */
  message: Omit<UIMessage, 'id'> & { id?: string };
  mode?: InboxMode;
  /** The sender's idempotency key. Defaults to the message's id: sending it again finds the first. */
  key?: string;
  /** The agent to run when nothing has run on the conversation yet; otherwise the last run's is used. */
  definition?: ProcessDefinition;
  /** Kept on the conversation: the plugins every run its messages start opts into from here, in place of the definition's. Null: the definition's again. */
  plugins?: string[] | null;
}

export interface SendResult {
  message: InboxMessage;
  /** False when the key had been sent already: this is that message, and nothing else happened. */
  created: boolean;
  /**
   * The run that will read it: the one going, for `queue` and `steer`; the
   * one that follows it, for `now`; the one started for it, with nothing going.
   */
  runId: string | null;
}

/**
 * Messages sent to a conversation while a run may be going on it: queued
 * behind the run, steered into it, or sent now in its place. The one place
 * that decides which, and the one that starts the run after.
 */
@Injectable()
export class ConversationMessages {
  constructor(
    @Inject(CONVERSATION_INBOX) private readonly inbox: ConversationInbox,
    @Inject(HARNESS_STORE) private readonly store: HarnessStore,
    @Inject(TRANSCRIPT_STORE) private readonly transcript: TranscriptStore,
    private readonly runs: RunService,
    @Inject(CONTINUATION_SCHEDULER) private readonly scheduler: ContinuationScheduler,
    @Inject(EVENT_PUBLISHER) private readonly events: EventPublisher,
    @Inject(UNIT_OF_WORK) private readonly uow: UnitOfWork,
  ) {}

  /**
   * In one transaction: the message written under the conversation's next
   * seq, holding its row, then the run going told, or a run started. A run
   * that ends between being found and being told is told nothing (`noteSent`
   * matches only a live run), and the send starts the next one itself. Its
   * own end, holding the same row to start a follow-up, waits for this, so
   * one of the two starts it and never both.
   */
  async send(input: SendInput): Promise<SendResult> {
    const mode = input.mode ?? 'queue';
    if (!INBOX_MODES.includes(mode)) throw new InvariantViolation(`\`mode\` is one of ${INBOX_MODES.join(', ')}.`);
    if (input.message?.role !== 'user' || !Array.isArray(input.message.parts)) {
      throw new InvariantViolation('A message sent to a conversation is a user message: `{ role: "user", parts: [...] }`.');
    }
    const id = newIdValue('inm');
    const message = { ...input.message, id: input.message.id || id } as UIMessage;
    const { tenantId, conversationId } = input;
    if (input.plugins !== undefined && input.plugins !== null) this.runs.checkPlugins(tenantId, input.plugins);

    return this.together(async () => {
      const added = await this.inbox.add({ id, tenantId, conversationId, mode, key: input.key ?? message.id, message, fromRunId: null });
      if (!added) throw new NotFound('conversation', conversationId);
      const active = await this.runs.activeRunForConversation(conversationId);
      if (!added.created) return { message: added.message, created: false, runId: active?.id ?? null };
      // Under the row lock the add took, so the run this send or a finish starts reads them. A run going keeps its own.
      if (input.plugins !== undefined) await this.transcript.setConversationPlugins(tenantId, conversationId, input.plugins);
      const { seq } = added.message;

      if (active) {
        const noted = await this.store.noteSent(
          active.id,
          mode === 'steer' ? { inboxSeq: seq } : mode === 'queue' ? { queuedSeq: seq } : { queuedSeq: seq, followUpRunId: inboxRunId(conversationId, seq) },
        );
        if (noted) {
          if (mode === 'steer') await this.scheduler.wake(noted.id);
          if (mode === 'now') await this.runs.cancel(tenantId, noted.id, 'a message was sent in its place');
          const reader = mode === 'now' ? (noted.followUpRunId ?? inboxRunId(conversationId, seq)) : noted.id;
          await this.events.publish([inboxEvent({ ...noted, id: reader }, [added.message])]);
          return { message: added.message, created: true, runId: reader };
        }
      }

      const runs = await this.store.listRunsForConversation(conversationId);
      const { run } = await this.runs.startFromInbox({
        id: inboxRunId(conversationId, seq),
        tenantId,
        conversationId,
        inboxSeq: seq,
        after: runs.at(-1) ?? null,
        ...(input.definition ? { definition: input.definition } : {}),
      });
      await this.events.publish([inboxEvent(run, [added.message])]);
      return { message: added.message, created: true, runId: run.id };
    });
  }

  async pending(conversationId: string): Promise<InboxMessage[]> {
    return this.inbox.pending(conversationId);
  }

  /** A message still waiting, deleted. A 409 once a turn has taken it. */
  async unsend(conversationId: string, id: string): Promise<void> {
    const removed = await this.inbox.remove(conversationId, id);
    if (removed === null) throw new NotFound('message', id);
    if (removed === 'delivered') throw new ConflictingState(`Message ${id} has been delivered: it is in the conversation now.`);
  }

  async drop(conversationId: string): Promise<number> {
    return this.inbox.drop(conversationId);
  }

  /**
   * Ends `run` with `end`, the write that makes it `status`, and starts
   * what follows: the follow-up a `now` message asked for, or, for a run
   * that completed, the next run for what was queued behind it or steered
   * in after its last turn. Nothing after a run that failed or was simply
   * cancelled: what waits, waits for the next start on the conversation.
   *
   * Decided from the run as `finalize` has it, so a run nobody sent to
   * costs one comparison. One that is owed a successor ends and starts it
   * in one transaction, holding the conversation's row as a send does, so a
   * pod dying between the two cannot leave the messages with no run. A send
   * that lands after the read and before the end shows on the row the end
   * returns, and is started for after. `delivered` is how far its turns
   * took the inbox.
   */
  async finish(run: Run, status: RunStatus, delivered: number, end: () => Promise<Run | null>): Promise<Run | null> {
    const conversationId = run.conversationId;
    if (!conversationId) return end();
    if (!owesSuccessor(run, status, delivered)) {
      const ended = await end();
      if (ended && owesSuccessor(ended, status, delivered)) await this.together(async () => this.startNext(ended, conversationId, await this.inbox.lockPending(conversationId)));
      return ended;
    }
    return this.together(async () => {
      const highest = await this.inbox.lockPending(conversationId);
      const ended = await end();
      if (ended) await this.startNext(ended, conversationId, highest);
      return ended;
    });
  }

  /** Under the conversation's lock. A send that found the run ended has started the next already. */
  private async startNext(after: Run, conversationId: string, highest: number): Promise<void> {
    if (highest === 0) return;
    if (await this.runs.activeRunForConversation(conversationId)) return;
    await this.runs.startFromInbox({
      id: after.followUpRunId ?? inboxRunId(conversationId, highest),
      tenantId: after.tenantId,
      conversationId,
      inboxSeq: highest,
      after,
    });
  }

  private together<T>(work: () => Promise<T>): Promise<T> {
    return this.uow.run(work);
  }
}

function owesSuccessor(run: Run, status: RunStatus, delivered: number): boolean {
  if (status === 'completed') return run.queuedSeq > 0 || run.inboxSeq > delivered || run.followUpRunId !== null;
  return status === 'cancelled' && run.followUpRunId !== null;
}

/** The run started for a conversation's inbox at `seq`: the same id however many times it is asked for. */
export function inboxRunId(conversationId: string, seq: number): string {
  return `run_${stableSuffix(`inbox:${conversationId}:${seq}`)}`;
}

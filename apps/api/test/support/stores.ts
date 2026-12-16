import { ConversationRepository } from '../../src/conversations/infrastructure/postgres/conversation.repository.js';
import type { UnitOfWork } from '../../src/database/unit-of-work.js';
import { PostgresConversationInbox } from '../../src/harness/infrastructure/postgres/postgres-conversation-inbox.js';
import { DEFAULT_RESOLVE_BATCHES, PostgresHarnessStore, type ResolveBatches } from '../../src/harness/infrastructure/postgres/postgres-harness-store.js';
import { PostgresTranscriptStore } from '../../src/harness/infrastructure/postgres/postgres-transcript-store.js';
import { SystemClock, type Clock } from '../../src/kernel/index.js';

/** The Postgres stores as `HarnessModule` builds them. */
export function harnessStore(uow: UnitOfWork, options: { clock?: Clock; batches?: ResolveBatches } = {}): PostgresHarnessStore {
  return new PostgresHarnessStore(uow, options.clock ?? new SystemClock(), options.batches ?? DEFAULT_RESOLVE_BATCHES);
}

export function transcriptStore(uow: UnitOfWork): PostgresTranscriptStore {
  return new PostgresTranscriptStore(new ConversationRepository(uow), uow);
}

export function conversationInbox(uow: UnitOfWork): PostgresConversationInbox {
  return new PostgresConversationInbox(uow);
}

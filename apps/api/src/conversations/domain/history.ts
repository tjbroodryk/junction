import type { UIMessage } from '@junction/shared/v1';
import { ConversationDiverged } from '../../kernel/index.js';

/** A stored message, as reconciliation needs to see it. */
export interface StoredMessage {
  id: string;
  position: number;
}

export interface Reconciliation {
  /** Messages to append, in order, with the positions they will take. */
  append: UIMessage[];
  /** Ids that were already stored and are being ignored entirely. */
  ignored: string[];
}

/**
 * Reconciles what a caller sent with what is already stored.
 *
 * **Stored history wins; a request may only add.** Three rules, and the third
 * is the one that makes this a refusal rather than a merge:
 *
 * 1. A message whose id is already stored is **ignored entirely** — not
 *    merged, not diffed, not updated. Whatever the caller thinks that message
 *    says, ours is the copy that the model saw and that tool calls reference.
 * 2. An unknown id that comes after every stored message is appended.
 * 3. An unknown id positioned *before* a stored one is `422
 *    conversation_diverged`, with the stored tail in the body.
 *
 * The reason for (3) is referential integrity rather than conservatism. Tool
 * call rows and the stream part log reference messages **by id**. A caller
 * that rewrote an assistant message could delete a `tool_use` block whose
 * `tool_result` is still in the prompt — which is not a junction error, it is
 * a provider 400 on the next turn, in a conversation that can no longer be
 * repaired because the block it needed is gone.
 *
 * `HistoryMode.Replace` is the escape hatch and is legal only while the
 * conversation is idle; it marks rows abandoned rather than deleting them, and
 * positions are never renumbered.
 *
 * After an interrupt the resume body is `{}` — the caller posted tool results,
 * which are not messages, so there is nothing here to reconcile.
 */
export function reconcile(
  stored: readonly StoredMessage[],
  incoming: readonly UIMessage[],
): Reconciliation {
  if (incoming.length === 0) return { append: [], ignored: [] };

  const known = new Map(stored.map((message) => [message.id, message.position]));
  const append: UIMessage[] = [];
  const ignored: string[] = [];

  // Everything after this point in the caller's list must be new. It only
  // moves forward, which is what makes "an unknown id before a stored one"
  // detectable at all.
  let seenNew = false;

  for (const message of incoming) {
    const position = known.get(message.id);

    if (position === undefined) {
      seenNew = true;
      append.push(message);
      continue;
    }

    if (seenNew) {
      // A stored message *after* something new: the caller is interleaving,
      // which means their idea of the order is not ours. Handing back the
      // stored ids is what lets them reconcile without a second round trip.
      throw new ConversationDiverged(
        `Message "${message.id}" is already stored but arrived after a new one. ` +
          'Stored history wins and may only be appended to — send only the messages you are adding.',
        stored.map((entry) => entry.id),
      );
    }

    ignored.push(message.id);
  }

  return { append, ignored };
}

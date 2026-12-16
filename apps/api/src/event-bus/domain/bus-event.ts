import { EventId, InvariantViolation } from '../../kernel/index.js';

/**
 * One thing that happened, as every transport carries it.
 *
 * `type` is dotted words (`run.completed`, `interrupt.opened`) because that is
 * what an AMQP topic exchange routes on, and every adapter matches it the same
 * way RabbitMQ does so a subscription means one thing whichever broker is
 * behind it. `key` is the aggregate the event is about — the run id, mostly —
 * and is what a broadcast listener filters on.
 *
 * The payload is a notification, not the record. A handler that needs the
 * current state reads the row; one that acts on the payload alone has to
 * accept that a later event may already have superseded it.
 */
export interface BusEvent {
  id: string;
  type: string;
  tenantId: string;
  key: string | null;
  payload: Record<string, unknown>;
  occurredAt: Date;
}

export type NewBusEvent = Omit<BusEvent, 'id' | 'occurredAt'> & { id?: string; occurredAt?: Date };

const WORD = /^[a-z0-9_-]+$/;

export function busEvent(input: NewBusEvent, now: Date = new Date()): BusEvent {
  assertEventType(input.type);
  return {
    id: input.id ?? EventId.create().value,
    type: input.type,
    tenantId: input.tenantId,
    key: input.key,
    payload: input.payload,
    occurredAt: input.occurredAt ?? now,
  };
}

export function assertEventType(type: string): void {
  if (!type.split('.').every((word) => WORD.test(word))) {
    throw new InvariantViolation(`Event type "${type}" must be dot-separated words of [a-z0-9_-]`);
  }
}

export function assertTopic(topic: string): void {
  if (!topic.split('.').every((word) => word === '*' || word === '#' || WORD.test(word))) {
    throw new InvariantViolation(`Topic "${topic}" must be dot-separated words, '*' or '#'`);
  }
}

/**
 * A set of AMQP topic patterns as one anchored regex: `*` is exactly one word,
 * `#` is zero or more.
 *
 * Matched against the type with a leading dot (`.run.completed`), which makes
 * every word carry its own separator and lets `#` swallow zero words without
 * leaving a dangling one — `run.#` matches `run`, `#.failed` matches `failed`.
 * Words are `[a-z0-9_-]` so nothing needs escaping, and only `\.`, `[^.]+`,
 * groups and `|` appear — the same string is a valid
 * JavaScript regex and a valid Postgres one; the Postgres adapter matches
 * inside its INSERT with it.
 */
export function topicRegex(topics: readonly string[]): string {
  if (topics.length === 0) throw new InvariantViolation('A subscription needs at least one topic');
  const alternatives = topics.map((topic) => {
    assertTopic(topic);
    return topic
      .split('.')
      .map((word) => (word === '#' ? '(\\.[^.]+)*' : word === '*' ? '\\.[^.]+' : `\\.${word}`))
      .join('');
  });
  return `^(${alternatives.join('|')})$`;
}

export function topicMatcher(topics: readonly string[]): (type: string) => boolean {
  const regex = new RegExp(topicRegex(topics));
  return (type) => regex.test(`.${type}`);
}

/** Exponential from a second, capped at a minute. `attempt` is the one that just failed. */
export function retryDelayMs(attempt: number): number {
  return Math.min(1_000 * 2 ** Math.max(0, attempt - 1), 60_000);
}

import { Logger } from '@nestjs/common';
import type { UnitOfWork } from '../../database/unit-of-work.js';
import { topicMatcher, type BusEvent, type NewBusEvent } from '../domain/bus-event.js';

/**
 * How a subscription shares events with the other pods running it.
 *
 * - `group`: each event is handled once per subscription name across the
 *   whole install — pods running the same name compete for it. Stored,
 *   retried with backoff, dead-lettered after `maxAttempts`. At least once,
 *   so a handler must be idempotent on `event.id`.
 * - `broadcast`: every live pod gets every event, nothing is stored, a failed
 *   handler is logged and that is the end of it. For waking things held in
 *   memory on whichever pod — an SSE reader — where the fallback is a poll.
 */
export type Delivery = 'group' | 'broadcast';

export interface Subscription {
  /** The consumer group for `group` delivery; a label in logs for `broadcast`. */
  name: string;
  /** AMQP topic patterns: `run.*`, `interrupt.#`, `#`. */
  topics: string[];
  delivery: Delivery;
  handle(event: BusEvent, context: { attempt: number }): Promise<void> | void;
  /** Events this pod handles at once for this subscription. Default 4. */
  concurrency?: number;
  /** Group only. Default 5. */
  maxAttempts?: number;
  /**
   * Broadcast only. Called when this pod may have missed broadcasts: its
   * listener was cut off and is back. Nothing is replayed, so a subscriber
   * holding state off them reads it afresh.
   */
  resync?(): void;
  /**
   * Broadcast only. Hears `signal` and `signalTo`, not `publish`: for a
   * subscriber that the publishing pod tells directly (`onPublished`), which
   * would otherwise hear every event in the deployment on every pod.
   */
  signalsOnly?: boolean;
}

/** Where an event reached this pod from: a durable `publish`, or a `signal` / `signalTo`. */
export type BroadcastSource = 'publish' | 'signal';

/** Told, on the publishing pod, of the events it has just published. */
export type PublishedListener = (events: readonly NewBusEvent[]) => void;

export interface EventPublisher {
  /** Durable: every matching group, plus broadcast listeners. */
  publish(events: NewBusEvent[]): Promise<void>;
  /**
   * A hint to live pods: broadcast listeners only, never stored, never
   * retried. For things too frequent to be worth a row — a chunk landing in
   * the stream log — where a missed one costs a poll interval.
   */
  signal(events: NewBusEvent[]): Promise<void>;
}

/**
 * This pod's published events, as they go out. Every publish passes
 * through `AfterCommitPublisher`, so a listener here hears all of them,
 * whichever service published.
 */
export class PublishedEvents {
  private readonly logger = new Logger(PublishedEvents.name);
  private readonly listeners: PublishedListener[] = [];

  onPublished(listener: PublishedListener): void {
    this.listeners.push(listener);
  }

  /** Never throws: the events are already committed. */
  notify(events: readonly NewBusEvent[]): void {
    for (const listener of this.listeners) {
      try {
        listener(events);
      } catch (error) {
        this.logger.warn(`a published-events listener failed: ${String(error)}`);
      }
    }
  }
}

export const PUBLISHED_EVENTS = Symbol('PublishedEvents');

/** Signals for one pod, by the id its bus goes by. */
export interface AddressedSignals {
  podId: string;
  events: NewBusEvent[];
}

export interface EventBus extends EventPublisher {
  /** This pod (`POD_ID`), as `signalTo` addresses it. */
  readonly podId: string;
  /**
   * Signals for named pods only: each reaches the broadcast listeners of the
   * pod it is addressed to and no other. One call is sent as few messages as
   * the transport allows, so a caller batches rather than calling per event.
   */
  signalTo(batches: AddressedSignals[]): Promise<void>;
  /** Before or after `start`; either way the subscription is live once `start` has resolved. */
  subscribe(subscription: Subscription): void;
  start(): Promise<void>;
  stop(): Promise<void>;
}

export const EVENT_BUS = Symbol('EventBus');
export const EVENT_PUBLISHER = Symbol('EventPublisher');

export const DEFAULT_CONCURRENCY = 4;
export const DEFAULT_MAX_ATTEMPTS = 5;

/**
 * Publishes once the surrounding transaction commits, so a listener never
 * hears about a write that was rolled back.
 *
 * The trade, chosen deliberately over an outbox: a pod that dies between the
 * commit and the send loses the event. Everything the harness publishes is a
 * notification about a row, the sweeper repairs runs from rows, and a
 * subscriber that must not miss anything reads the rows it cares about rather
 * than trusting the stream to be complete.
 *
 * Never rejects. A failed send is logged here, because the callers are state
 * transitions that have already happened.
 */
export class AfterCommitPublisher implements EventPublisher {
  private readonly logger = new Logger(AfterCommitPublisher.name);

  constructor(
    private readonly uow: UnitOfWork,
    private readonly bus: EventPublisher,
    private readonly published: PublishedEvents,
  ) {}

  async publish(events: NewBusEvent[]): Promise<void> {
    if (events.length === 0) return;
    this.uow.afterCommit(() => {
      // Whether or not the send succeeds: what they are about has committed.
      this.published.notify(events);
      return this.bus.publish(events).catch((error: unknown) => this.failed('publish', events, error));
    });
  }

  async signal(events: NewBusEvent[]): Promise<void> {
    if (events.length === 0) return;
    this.uow.afterCommit(() => this.bus.signal(events).catch((error: unknown) => this.failed('signal', events, error)));
  }

  private failed(what: string, events: NewBusEvent[], error: unknown): void {
    this.logger.warn(`Could not ${what} ${events.map((event) => event.type).join(', ')}: ${String(error)}`);
  }
}

/**
 * The broadcast half every adapter shares: once an event has reached this
 * pod, hand it to each local broadcast subscription whose topics match.
 */
export class LocalBroadcast {
  private readonly logger = new Logger(LocalBroadcast.name);
  private readonly listeners: { subscription: Subscription; matches: (type: string, source: BroadcastSource) => boolean }[] = [];

  add(subscription: Subscription): void {
    const matches = topicMatcher(subscription.topics);
    this.listeners.push({
      subscription,
      matches: (type, source) => (source === 'signal' || !subscription.signalsOnly) && matches(type),
    });
  }

  get size(): number {
    return this.listeners.length;
  }

  /** What was broadcast while this pod could not hear it is gone: each subscription that holds state off it is told. */
  resync(): void {
    for (const { subscription } of this.listeners) {
      try {
        subscription.resync?.();
      } catch (error) {
        this.logger.warn(`broadcast ${subscription.name} failed to resync: ${String(error)}`);
      }
    }
  }

  wants(type: string, source: BroadcastSource): boolean {
    return this.listeners.some((listener) => listener.matches(type, source));
  }

  /** Every topic some subscription here hears, from signals or publishes. */
  topics(): string[] {
    return [...new Set(this.listeners.flatMap(({ subscription }) => subscription.topics))];
  }

  /** Topics some subscription here hears from durable publishes: what a broker binds to its events exchange. */
  publishTopics(): string[] {
    return [...new Set(this.listeners.filter(({ subscription }) => !subscription.signalsOnly).flatMap(({ subscription }) => subscription.topics))];
  }

  async deliver(event: BusEvent, source: BroadcastSource): Promise<void> {
    await Promise.all(
      this.listeners
        .filter((listener) => listener.matches(event.type, source))
        .map(async ({ subscription }) => {
          try {
            await subscription.handle(event, { attempt: 1 });
          } catch (error) {
            this.logger.warn(`broadcast ${subscription.name} failed on ${event.type} ${event.id}: ${String(error)}`);
          }
        }),
    );
  }
}

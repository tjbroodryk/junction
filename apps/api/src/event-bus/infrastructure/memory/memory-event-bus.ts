import { Logger } from '@nestjs/common';
import { newPodId } from '../../../kernel/index.js';
import { busEvent, retryDelayMs, topicMatcher, type BusEvent, type NewBusEvent } from '../../domain/bus-event.js';
import { DEFAULT_MAX_ATTEMPTS, LocalBroadcast, type AddressedSignals, type EventBus, type Subscription } from '../../application/event-bus.js';

interface Group {
  members: Subscription[];
  next: number;
  matches: (type: string) => boolean;
}

/**
 * The bus inside one pod: for the test suite, `junction sim`, and a
 * single pod that has nobody to share events with.
 *
 * Same contract as the brokers — a group name subscribed twice gets each
 * event once, round-robin between them; a failed group handler is retried
 * with backoff and dead-lettered — minus durability, so a restart loses
 * anything not yet handled. `concurrency` is not enforced: nothing here is
 * worth throttling.
 */
export class MemoryEventBus implements EventBus {
  private readonly logger = new Logger(MemoryEventBus.name);
  private readonly groups = new Map<string, Group>();
  private readonly broadcast = new LocalBroadcast();
  private readonly inFlight = new Set<Promise<void>>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private stopped = false;

  readonly podId: string;
  /** Every durable event published, in order. What a test asserts on. */
  readonly published: BusEvent[] = [];
  /** Every addressed signal, this pod's or not: there is no other pod here to hear the rest. */
  readonly addressed: AddressedSignals[] = [];
  readonly deadLetters: { subscription: string; event: BusEvent; error: string }[] = [];

  constructor(private readonly options: { retryDelayMs?: (attempt: number) => number; podId?: string } = {}) {
    this.podId = options.podId ?? newPodId();
  }

  subscribe(subscription: Subscription): void {
    if (subscription.delivery === 'broadcast') {
      this.broadcast.add(subscription);
      return;
    }
    const group = this.groups.get(subscription.name);
    if (group) {
      group.members.push(subscription);
      return;
    }
    this.groups.set(subscription.name, { members: [subscription], next: 0, matches: topicMatcher(subscription.topics) });
  }

  async start(): Promise<void> {
    this.stopped = false;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
  }

  async publish(events: NewBusEvent[]): Promise<void> {
    for (const input of events) {
      const event = busEvent(input);
      this.published.push(event);
      for (const [name, group] of this.groups) {
        if (group.matches(event.type)) this.dispatch(name, group, event, 1);
      }
      this.track(this.broadcast.deliver(event, 'publish'));
    }
  }

  async signal(events: NewBusEvent[]): Promise<void> {
    for (const input of events) this.track(this.broadcast.deliver(busEvent(input), 'signal'));
  }

  async signalTo(batches: AddressedSignals[]): Promise<void> {
    for (const batch of batches) {
      this.addressed.push(batch);
      if (batch.podId === this.podId) await this.signal(batch.events);
    }
  }

  /**
   * Waits until every handler has finished and no retry is pending. The test
   * helper; bounded so a handler that keeps failing fails the test instead of
   * hanging it.
   */
  async settle(maxRounds = 200): Promise<void> {
    for (let round = 0; round < maxRounds; round += 1) {
      if (this.inFlight.size === 0 && this.timers.size === 0) return;
      await Promise.all([...this.inFlight]);
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    throw new Error('MemoryEventBus did not settle');
  }

  private dispatch(name: string, group: Group, event: BusEvent, attempt: number): void {
    if (this.stopped) return;
    const member = group.members[group.next % group.members.length];
    group.next += 1;
    if (!member) return;
    const maxAttempts = member.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    this.track(
      (async () => {
        // Off the publisher's stack, as it would be with a broker.
        await Promise.resolve();
        try {
          await member.handle(event, { attempt });
        } catch (error) {
          if (attempt >= maxAttempts) {
            this.logger.warn(`${name} dead-lettered ${event.type} ${event.id} after ${attempt} attempts: ${String(error)}`);
            this.deadLetters.push({ subscription: name, event, error: String(error) });
            return;
          }
          const delay = (this.options.retryDelayMs ?? retryDelayMs)(attempt);
          const timer = setTimeout(() => {
            this.timers.delete(timer);
            this.dispatch(name, group, event, attempt + 1);
          }, delay);
          this.timers.add(timer);
        }
      })(),
    );
  }

  private track(work: Promise<void>): void {
    this.inFlight.add(work);
    void work.finally(() => this.inFlight.delete(work));
  }
}

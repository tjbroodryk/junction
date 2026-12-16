import { Inject, Injectable } from '@nestjs/common';
import { EVENT_BUS, EVENT_PUBLISHER, type EventBus, type EventPublisher } from '../../event-bus/application/event-bus.js';
import type { ToolSender } from './tool-hand-outs.js';

/** Calls are waiting on a tool queue: the tenant, and `payload.queue`. A signal, never stored. */
export const TOOL_QUEUE_READY = 'tool_queue.ready';

/**
 * The `pull` transport: the calls wait in the store, and a signal wakes the
 * lease polls waiting on their queue, on whichever pod holds them. A signal
 * that goes missing costs a waiting poll its next look.
 */
export class PullToolSignal implements Extract<ToolSender, { kind: 'pull' }> {
  readonly kind = 'pull' as const;
  /** Queues with calls offered since the last signal went: a burst on one queue is one signal. */
  private pending = new Map<string, { tenantId: string; queue: string }>();
  private flushing: Promise<void> | null = null;

  constructor(@Inject(EVENT_PUBLISHER) private readonly events: EventPublisher) {}

  async ready(tenantId: string, queue: string): Promise<void> {
    this.pending.set(keyOf(tenantId, queue), { tenantId, queue });
    // Everything offered before the next macrotask goes in the same send.
    this.flushing ??= new Promise<void>((resolve) => setTimeout(resolve, 0)).then(() => this.flush());
    await this.flushing;
  }

  private async flush(): Promise<void> {
    const ready = [...this.pending.values()];
    this.pending = new Map();
    this.flushing = null;
    if (ready.length === 0) return;
    await this.events.signal(ready.map(({ tenantId, queue }) => ({ type: TOOL_QUEUE_READY, tenantId, key: null, payload: { queue } })));
  }
}

/** Lease requests on this pod waiting for a call to turn up on their queue. */
@Injectable()
export class ToolLeasePolls {
  private readonly waiting = new Map<string, Set<() => void>>();

  constructor(@Inject(EVENT_BUS) bus: EventBus) {
    bus.subscribe({
      name: 'tool-lease-polls',
      delivery: 'broadcast',
      topics: [TOOL_QUEUE_READY],
      handle: (event) => {
        const queue = event.payload.queue;
        if (!event.tenantId || typeof queue !== 'string') return;
        this.wake(keyOf(event.tenantId, queue));
        this.wake(keyOf(null, queue));
      },
      // Signals may have been missed: everyone looks again.
      resync: () => {
        for (const key of [...this.waiting.keys()]) this.wake(key);
      },
    });
  }

  /**
   * Armed before the lease looks, so a call offered between the look and the
   * wait still wakes it. `ready` resolves on a signal for any of the queues
   * or after `ms`, whichever is first. A null tenant is the install's
   * workers: any tenant's call wakes them.
   */
  arm(tenantId: string | null, queues: readonly string[], ms: number, signal?: AbortSignal): { ready: Promise<void>; cancel(): void } {
    const keys = queues.map((queue) => keyOf(tenantId, queue));
    let done: () => void = () => {};
    const ready = new Promise<void>((resolve) => {
      const timer = setTimeout(() => done(), ms);
      done = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        for (const key of keys) {
          this.waiting.get(key)?.delete(done);
          if (this.waiting.get(key)?.size === 0) this.waiting.delete(key);
        }
        resolve();
      };
      signal?.addEventListener('abort', done, { once: true });
    });
    for (const key of keys) {
      const set = this.waiting.get(key) ?? new Set();
      set.add(done);
      this.waiting.set(key, set);
    }
    return { ready, cancel: () => done() };
  }

  private wake(key: string): void {
    for (const done of [...(this.waiting.get(key) ?? [])]) done();
  }
}

/** A null tenant's key can't be a tenant's: no tenant id is empty. */
function keyOf(tenantId: string | null, queue: string): string {
  return `${tenantId ?? ''}\u0000${queue}`;
}

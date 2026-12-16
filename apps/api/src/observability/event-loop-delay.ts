import { Injectable, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import { Metrics } from './metrics.js';

const EVERY_MS = 50;

/**
 * How late a 50 ms timer fires, every time it fires. Late means the event
 * loop was busy: a query's answer sitting unread on its socket, its
 * connection still checked out, waits the same.
 */
@Injectable()
export class EventLoopDelay implements OnModuleInit, OnApplicationShutdown {
  private timer: ReturnType<typeof setTimeout> | null = null;

  onModuleInit(): void {
    const tick = (due: number) => {
      this.timer = setTimeout(() => {
        const now = performance.now();
        Metrics.EventLoopDelay.observe({}, Math.max(0, now - due) / 1_000);
        tick(now + EVERY_MS);
      }, EVERY_MS);
      this.timer.unref?.();
    };
    tick(performance.now() + EVERY_MS);
  }

  onApplicationShutdown(): void {
    if (this.timer) clearTimeout(this.timer);
  }
}

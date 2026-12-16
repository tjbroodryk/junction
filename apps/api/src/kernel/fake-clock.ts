import type { Clock } from './clock.js';

/** A clock a test moves by hand. Starts at a fixed instant so output is reproducible. */
export class FakeClock implements Clock {
  private current: number;

  constructor(start = new Date('2026-01-01T00:00:00Z')) {
    this.current = start.getTime();
  }

  now(): Date {
    return new Date(this.current);
  }

  advance(ms: number): void {
    this.current += ms;
  }

  set(to: Date): void {
    this.current = to.getTime();
  }
}

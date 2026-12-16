import { AsyncLocalStorage } from 'node:async_hooks';

const steps = new AsyncLocalStorage<string>();

/**
 * Steps of one run going together. A store may hold the writes they make
 * for the rest of the event-loop turn and send each kind as one statement:
 * five tool steps opening their frames cost one round trip, not five.
 * Outside, every write goes when it is made. "Together" is the one word for
 * this throughout: `AdmissionTogether`, `acquireTogether`, `takeTogether`.
 */
export const Together = {
  run<T>(runId: string, work: () => Promise<T>): Promise<T> {
    return steps.run(runId, work);
  },
  /** The run whose steps the caller goes together with, if any. */
  current(): string | null {
    return steps.getStore() ?? null;
  },
};

import type { UnitOfWork } from '../../database/unit-of-work.js';
import type { ContinuationScheduler, WakeOptions } from './ports.js';

/**
 * `CONTINUATION_SCHEDULER` as everything but the module's own lifecycle sees
 * it: a wake or a drain asked for inside a transaction goes once it commits,
 * as `AfterCommitPublisher` does for events.
 *
 * Sent from inside, a wake can reach a pod that loads the run before the
 * change it is about is visible: it finds nothing to do and parks, and the
 * run's due stamp, not yet committed either, does not bring it back until
 * the sweep. In push mode the wake is also an HTTP call made while the
 * transaction holds its connection.
 *
 * Outside a transaction it is the adapter, awaited, errors and all. Inside,
 * a send that fails after the commit is logged by the unit of work; the
 * run's `next_wake_at`, stamped with the change, is the sweeper's to deliver.
 */
export class AfterCommitScheduler implements ContinuationScheduler {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly inner: ContinuationScheduler,
  ) {}

  async wake(runId: string, options?: WakeOptions): Promise<void> {
    if (!this.uow.inTransaction) return this.inner.wake(runId, options);
    this.uow.afterCommit(() => this.inner.wake(runId, options));
  }

  async drain(resourceKey: string, options?: WakeOptions): Promise<void> {
    if (!this.uow.inTransaction) return this.inner.drain(resourceKey, options);
    this.uow.afterCommit(() => this.inner.drain(resourceKey, options));
  }

  async stopReceiving(): Promise<void> {
    await this.inner.stopReceiving?.();
  }
}

import { afterAll, describe, expect, test } from 'bun:test';
import { PgUnitOfWork } from '../../src/database/unit-of-work.js';
import { AfterCommitScheduler } from '../../src/harness/application/after-commit-scheduler.js';
import type { ContinuationScheduler } from '../../src/harness/application/ports.js';
import { closeTestPool, testDb } from '../support/database.js';

/** What the adapter was asked to send, in order, and whether a transaction was open when it was. */
function recording(fail = false) {
  const sent: string[] = [];
  let stopped = false;
  const scheduler: ContinuationScheduler = {
    async wake(runId) {
      if (fail) throw new Error('broker down');
      sent.push(`wake:${runId}`);
    },
    async drain(resourceKey) {
      sent.push(`drain:${resourceKey}`);
    },
    async stopReceiving() {
      stopped = true;
    },
  };
  return { scheduler, sent, stopped: () => stopped };
}

describe('the after-commit scheduler', () => {
  afterAll(closeTestPool);

  test('a wake or drain asked for in a transaction goes once it commits, in order; a rolled-back one never goes', async () => {
    const uow = new PgUnitOfWork(testDb() as never);
    const adapter = recording();
    const scheduler = new AfterCommitScheduler(uow, adapter.scheduler);

    await uow.run(async () => {
      await scheduler.wake('run_a');
      await scheduler.drain('k');
      expect(adapter.sent).toEqual([]);
    });
    expect(adapter.sent).toEqual(['wake:run_a', 'drain:k']);

    await uow
      .run(async () => {
        await scheduler.wake('run_rolled_back');
        throw new Error('abort');
      })
      .catch(() => undefined);
    expect(adapter.sent).toEqual(['wake:run_a', 'drain:k']);
  });

  test('outside a transaction it is the adapter: sent at once, and its failure is the caller’s', async () => {
    const uow = new PgUnitOfWork(testDb() as never);
    const adapter = recording();
    await new AfterCommitScheduler(uow, adapter.scheduler).wake('run_now');
    expect(adapter.sent).toEqual(['wake:run_now']);

    await expect(new AfterCommitScheduler(uow, recording(true).scheduler).wake('run_now')).rejects.toThrow('broker down');
  });

  test('a send that fails after the commit does not undo it or fail the transaction', async () => {
    const uow = new PgUnitOfWork(testDb() as never);
    const scheduler = new AfterCommitScheduler(uow, recording(true).scheduler);
    expect(
      await uow.run(async () => {
        await scheduler.wake('run_a');
        return 'committed';
      }),
    ).toBe('committed');
  });

  test('stopping is passed through to the adapter', async () => {
    const adapter = recording();
    await new AfterCommitScheduler(new PgUnitOfWork(testDb() as never), adapter.scheduler).stopReceiving();
    expect(adapter.stopped()).toBe(true);
  });
});

import { describe, expect, test } from 'bun:test';
import { FakeClock } from '../../src/kernel/fake-clock.js';
import { LocalScheduler } from '../../src/harness/infrastructure/memory/local-scheduler.js';

/** Advances and drains that finish when the test says. */
function held() {
  const open = new Map<string, () => void>();
  const started: string[] = [];
  const work = (name: string) =>
    new Promise<void>((resolve) => {
      started.push(name);
      open.set(name, resolve);
    });
  return {
    started,
    running: () => [...open.keys()],
    finish: (name: string) => {
      open.get(name)?.();
      open.delete(name);
    },
    advancer: { advance: (runId: string) => work(runId) },
    drainer: { drain: (key: string) => work(`drain:${key}`) },
  };
}

const turn = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('the local scheduler', () => {
  test('runs at most its concurrency of advances, and starts the next as one finishes', async () => {
    const scheduler = new LocalScheduler(new FakeClock(), 2);
    const work = held();
    scheduler.attach(work.advancer, work.drainer);
    for (const run of ['a', 'b', 'c', 'd']) await scheduler.wake(run);
    await scheduler.tick();
    expect(work.started).toEqual(['a', 'b']);

    work.finish('a');
    await turn();
    await turn();
    expect(work.started).toEqual(['a', 'b', 'c']);
    expect(work.running()).toEqual(['b', 'c']);
  });

  test('drains are not held behind advances', async () => {
    const scheduler = new LocalScheduler(new FakeClock(), 1);
    const work = held();
    scheduler.attach(work.advancer, work.drainer);
    await scheduler.wake('a');
    await scheduler.wake('b');
    await scheduler.drain('k');
    await scheduler.tick();
    expect(work.started).toEqual(['drain:k', 'a']);
  });

  test('an urgent wake goes ahead of the line, and moves up a run already waiting in it', async () => {
    const scheduler = new LocalScheduler(new FakeClock(), 1);
    const work = held();
    scheduler.attach(work.advancer, work.drainer);
    for (const run of ['a', 'b', 'c']) await scheduler.wake(run);
    await scheduler.tick();
    await scheduler.wake('d', { priority: 'urgent' });
    await scheduler.wake('c', { priority: 'urgent' });
    for (const run of ['d', 'c', 'b']) {
      work.finish(work.running()[0]!);
      await turn();
      await turn();
      expect(work.running()).toEqual([run]);
    }
    work.finish('b');
    await turn();
    await turn();
    // c's place in the normal line was skipped: it ran once, from the urgent one.
    expect(work.started).toEqual(['a', 'd', 'c', 'b']);
  });

  test('new runs wait behind runs under way, and a new run woken as under way moves up', async () => {
    const scheduler = new LocalScheduler(new FakeClock(), 1);
    const work = held();
    scheduler.attach(work.advancer, work.drainer);
    await scheduler.wake('busy');
    await scheduler.tick();
    for (const run of ['new1', 'new2']) await scheduler.wake(run, { priority: 'new' });
    await scheduler.wake('ongoing');
    await scheduler.wake('new2');
    // A wake no higher than where a run waits leaves it there.
    await scheduler.wake('ongoing', { priority: 'new' });
    for (const run of ['ongoing', 'new2', 'new1']) {
      work.finish(work.running()[0]!);
      await turn();
      await turn();
      expect(work.running()).toEqual([run]);
    }
    expect(work.started).toEqual(['busy', 'ongoing', 'new2', 'new1']);
  });

  test('a run woken again before its advance starts is advanced once', async () => {
    const scheduler = new LocalScheduler(new FakeClock(), 1);
    const work = held();
    scheduler.attach(work.advancer, work.drainer);
    for (const run of ['a', 'b', 'b', 'b']) await scheduler.wake(run);
    await scheduler.tick();
    work.finish('a');
    await turn();
    await turn();
    work.finish('b');
    await turn();
    await turn();
    expect(work.started).toEqual(['a', 'b']);
  });
});

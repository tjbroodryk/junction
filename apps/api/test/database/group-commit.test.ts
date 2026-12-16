import { describe, expect, test } from 'bun:test';
import { GroupCommit } from '../../src/database/group-commit.js';

/** A send that holds each batch until let go, recording what went together. */
function held() {
  const batches: number[][] = [];
  const pending: (() => void)[] = [];
  const send = (inputs: number[]) => {
    batches.push(inputs);
    return new Promise<number[]>((resolve) => pending.push(() => resolve(inputs.map((n) => n * 10))));
  };
  const letGo = () => pending.splice(0).forEach((resolve) => resolve());
  return { batches, send, letGo };
}

describe('group commit', () => {
  test('sends at once while there is room, and what arrives while it is full goes in the next batch', async () => {
    const { batches, send, letGo } = held();
    const commit = new GroupCommit(send, { kind: 'test', concurrency: 2, maxBatch: 10, maxWaitMs: 0, waitFrom: 1 });
    const outs = [1, 2, 3, 4, 5].map((n) => commit.add(n));
    expect(batches).toEqual([[1], [2]]);
    letGo();
    await Promise.resolve();
    await Bun.sleep(0);
    expect(batches).toEqual([[1], [2], [3, 4, 5]]);
    letGo();
    expect(await Promise.all(outs)).toEqual([10, 20, 30, 40, 50]);
  });

  test('a batch that fails is sent again one at a time, so only the bad one fails its caller', async () => {
    const sent: number[][] = [];
    const commit = new GroupCommit(
      async (inputs: number[]) => {
        sent.push(inputs);
        if (inputs.includes(3)) throw new Error('bad 3');
        return inputs;
      },
      { kind: 'test', concurrency: 1, maxBatch: 10, maxWaitMs: 0, waitFrom: 1 },
    );
    const first = commit.add(1);
    const rest = [2, 3, 4].map((n) => commit.add(n).catch((error: Error) => error.message));
    expect(await first).toBe(1);
    expect(await Promise.all(rest)).toEqual([2, 'bad 3', 4]);
    expect(sent).toEqual([[1], [2, 3, 4], [2], [3], [4]]);
  });

  test('with a batch out and room for another, a short one waits up to maxWaitMs for company; with none out, nothing waits', async () => {
    const { batches, send, letGo } = held();
    const commit = new GroupCommit(send, { kind: 'test', concurrency: 4, maxBatch: 10, maxWaitMs: 20, waitFrom: 1 });
    const outs = [commit.add(1)];
    expect(batches).toEqual([[1]]);
    outs.push(commit.add(2), commit.add(3));
    await Bun.sleep(5);
    expect(batches).toEqual([[1]]);
    outs.push(commit.add(4));
    await Bun.sleep(30);
    expect(batches).toEqual([[1], [2, 3, 4]]);
    letGo();
    expect(await Promise.all(outs)).toEqual([10, 20, 30, 40]);

    // Nothing out now: sent at once.
    const alone = commit.add(5);
    expect(batches).toEqual([[1], [2, 3, 4], [5]]);
    letGo();
    expect(await alone).toBe(50);
  });

  test('a write on rows a batch out holds waits for it to commit, and goes with the others queued on the same rows, past maxBatch', async () => {
    const { batches, send, letGo } = held();
    const runOf = (n: number) => `run${Math.floor(n / 10)}`;
    const commit = new GroupCommit(send, { kind: 'test', concurrency: 4, maxBatch: 2, maxWaitMs: 0, waitFrom: 1, keysOf: (n: number) => [runOf(n)] });
    const first = commit.add(1);
    expect(batches).toEqual([[1]]);
    // 2 and 3 are on run0, which the batch out holds; 21 is not, and goes now.
    const rest = [2, 21, 3].map((n) => commit.add(n));
    expect(batches).toEqual([[1], [21]]);
    letGo();
    await first;
    await Bun.sleep(0);
    // run0 let go: 2 and 3 go together.
    expect(batches).toEqual([[1], [21], [2, 3]]);
    letGo();
    expect(await Promise.all(rest)).toEqual([20, 210, 30]);

    // Nothing out: a batch takes its first two, then every other queued on runs it has, past the cap.
    const { batches: cut, send: sendCut, letGo: letGoCut } = held();
    const grouped = new GroupCommit(sendCut, { kind: 'test', concurrency: 1, maxBatch: 2, maxWaitMs: 0, waitFrom: 1, keysOf: (n: number) => [runOf(n)] });
    const outs = [100, 1, 11, 2, 12, 31, 3].map((n) => grouped.add(n));
    expect(cut).toEqual([[100]]);
    letGoCut();
    await Bun.sleep(0);
    expect(cut).toEqual([[100], [1, 11, 2, 12, 3]]);
    letGoCut();
    await Bun.sleep(0);
    expect(cut).toEqual([[100], [1, 11, 2, 12, 3], [31]]);
    letGoCut();
    expect(await Promise.all(outs)).toEqual([1000, 10, 110, 20, 120, 310, 30]);
  });

  test('a batch that fills to maxBatch goes without waiting', async () => {
    const { batches, send, letGo } = held();
    const commit = new GroupCommit(send, { kind: 'test', concurrency: 4, maxBatch: 3, maxWaitMs: 1_000, waitFrom: 1 });
    const outs = [1, 2, 3, 4].map((n) => commit.add(n));
    expect(batches).toEqual([[1], [2, 3, 4]]);
    letGo();
    expect(await Promise.all(outs)).toEqual([10, 20, 30, 40]);
  });

  test('a short batch waits for company only while waitFrom batches are out', async () => {
    const { batches, send, letGo } = held();
    const commit = new GroupCommit(send, { kind: 'test', concurrency: 4, maxBatch: 10, maxWaitMs: 1_000, waitFrom: 2 });
    // One out, under waitFrom: the next goes at once rather than waiting.
    const outs = [commit.add(1), commit.add(2)];
    expect(batches).toEqual([[1], [2]]);
    // Two out: now a short one waits.
    outs.push(commit.add(3));
    await Bun.sleep(5);
    expect(batches).toEqual([[1], [2]]);
    // Both let go: none out, so it goes without the rest of the wait.
    letGo();
    await Promise.all(outs.slice(0, 2));
    await Bun.sleep(0);
    expect(batches).toEqual([[1], [2], [3]]);
    letGo();
    expect(await Promise.all(outs)).toEqual([10, 20, 30]);
  });
});

import { describe, expect, test } from 'bun:test';
import { RunWatch } from '../../src/harness/application/run-signals.js';
import { RunChunkReader } from '../../src/harness/application/run-chunk.reader.js';
import { RunEventReader } from '../../src/harness/interface/run-event.reader.js';
import { TENANT, readFileTool, settled, world } from './support.js';

describe('the run stream', () => {
  test('replays every turn as UI chunks, and resumes from Last-Event-ID', async () => {
    const w = world([
      { text: 'let me look', toolCalls: [{ toolCallId: 'c1', toolName: 'read_file', input: { path: 'a' } }] },
      { text: 'done' },
    ]);
    const reader = new RunChunkReader(w.store, w.turns, w.signals);
    const { run } = await w.runs.start({
      tenantId: TENANT,
      definition: { kind: 'agent', name: 'agent', model: 'primary', tools: [readFileTool()], compaction: 'off' },
      input: 'go',
    });
    await settled(w, run.id);
    const [call] = await w.interrupts.openUnderRoot(TENANT, run.id);
    await w.interrupts.resolve(TENANT, call!.id, { outcome: 'success', output: 'x' }, 't');
    await settled(w, run.id);

    const events = [];
    for await (const event of reader.follow(run.id)) events.push(event);
    const types = events.map((event) => event.chunk.type);
    expect(types.filter((type) => type === 'start')).toHaveLength(2);
    expect(types).toContain('tool-input-available');
    expect(types.at(-1)).toBe('finish');

    // A reconnect at the third chunk gets everything after it, once.
    const resumed = [];
    for await (const event of reader.follow(run.id, { after: events[2]?.id })) resumed.push(event);
    expect(resumed.map((event) => event.id)).toEqual(events.slice(3).map((event) => event.id));
  });

  test('a reader attached before the run starts is woken by the bus, not the fallback poll', async () => {
    const w = world([{ text: 'all done' }]);
    const { run } = await w.runs.start({
      tenantId: TENANT,
      definition: { kind: 'agent', name: 'agent', model: 'primary', compaction: 'off' },
      input: 'go',
    });

    const startedAt = Date.now();
    const following = (async () => {
      const types: string[] = [];
      for await (const event of w.stream.follow(run.id)) types.push(event.chunk.type);
      return types;
    })();
    await settled(w, run.id);
    const types = await following;

    expect(types.at(-1)).toBe('finish');
    // The fallback is a second; anything near it means the wake never came.
    expect(Date.now() - startedAt).toBeLessThan(500);
  });

  test('a flush goes only to the pods following the run elsewhere, gathered per step', async () => {
    const w = world([{ text: 'one' }, { text: 'two' }]);
    const broadcast: string[] = [];
    w.bus.subscribe({ name: 'test-flushes', delivery: 'broadcast', topics: ['stream.*'], handle: (event) => void broadcast.push(event.type) });
    const start = () => w.runs.start({ tenantId: TENANT, definition: { kind: 'agent', name: 'agent', model: 'primary', compaction: 'off' }, input: 'go' });

    // Followed only here: readers are woken directly, the bus hears nothing.
    const first = (await start()).run;
    const local = (async () => {
      for await (const _ of w.stream.follow(first.id));
    })();
    await settled(w, first.id);
    await local;
    expect(broadcast).toEqual([]);
    expect(w.bus.addressed).toEqual([]);

    // Followed from elsewhere, by the root: addressed to that pod alone, and
    // sent by the end of the turn rather than left in a timer.
    const second = (await start()).run;
    await w.watchers.heartbeat('pod_elsewhere', [second.rootRunId], 30_000);
    await settled(w, second.id);
    expect(broadcast).toEqual([]);
    expect(w.bus.addressed.length).toBeGreaterThan(0);
    for (const batch of w.bus.addressed) {
      expect(batch.podId).toBe('pod_elsewhere');
      const steps = batch.events.map((event) => event.payload.attemptId);
      expect(new Set(steps).size).toBe(steps.length);
    }
  });
});

describe('a reader of a run waiting on its caller', () => {
  test('reads nothing while nothing moves, and wakes when the answer lands', async () => {
    const w = world([{ text: 'look', toolCalls: [{ toolCallId: 'c1', toolName: 'read_file', input: { path: 'a' } }] }, { text: 'done' }]);
    const { run } = await w.runs.start({ tenantId: TENANT, definition: { kind: 'agent', name: 'agent', model: 'primary', tools: [readFileTool()], compaction: 'off' }, input: 'go' });
    expect((await settled(w, run.id)).status).toBe('waiting');

    let reads = 0;
    const load = w.store.loadRunState.bind(w.store);
    w.store.loadRunState = async (id) => {
      reads += 1;
      return load(id);
    };
    const events: string[] = [];
    const following = (async () => {
      for await (const event of new RunEventReader(w.store, w.turns, w.signals).follow(run.id)) events.push(event.chunk.type);
    })();

    // Past the one settling reload a new watch makes, then quiet.
    await Bun.sleep(2_500);
    const before = reads;
    await Bun.sleep(1_500);
    expect(reads - before).toBe(0);

    const [call] = await w.interrupts.openUnderRoot(TENANT, run.id);
    await w.interrupts.resolve(TENANT, call?.id ?? '', { outcome: 'success', output: 'x' }, 'test');
    await settled(w, run.id);
    await following;
    expect(events.at(-1)).toBe('end');
  }, 15_000);
});

describe('a run watch', () => {
  test('gathers a burst of flushes into one wake, no sooner than the gap, and says only chunks moved', async () => {
    const watch = new RunWatch(() => {});
    const first = watch.next();
    watch.poke({ kind: 'stream', runId: 'r', attemptId: 's', seq: 3 });
    watch.poke({ kind: 'stream', runId: 'r', attemptId: 's', seq: 7 });
    const startedAt = Date.now();
    const wake = await first;
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(100);
    expect(wake.state).toBe(false);
    expect([...wake.streams]).toEqual([['s', { runId: 'r', seq: 7 }]]);

    watch.poke({ kind: 'state' });
    const after = Date.now();
    expect((await watch.next()).state).toBe(true);
    expect(Date.now() - after).toBeGreaterThanOrEqual(100);

    // Nothing moving is no wake at all: no timer reads the rows regardless. Closing ends the wait.
    const quiet = watch.next();
    const outcome = await Promise.race([quiet.then(() => 'woken'), Bun.sleep(300).then(() => 'still waiting')]);
    expect(outcome).toBe('still waiting');
    watch.close();
    expect(await quiet).toEqual({ state: false, streams: new Map() });
  });
});

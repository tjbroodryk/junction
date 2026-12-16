import { describe, expect, test } from 'bun:test';
import { PublishedEvents } from '../../src/event-bus/application/event-bus.js';
import type { NewBusEvent } from '../../src/event-bus/domain/bus-event.js';
import { MemoryEventBus } from '../../src/event-bus/infrastructure/memory/memory-event-bus.js';
import type { RunWatcherRegistry } from '../../src/harness/application/ports.js';
import { RunSignals, type RunWatch } from '../../src/harness/application/run-signals.js';
import { MemoryRunWatcherRegistry } from '../../src/harness/infrastructure/memory/memory-run-watcher-registry.js';

/** A pod: its own bus and its own published events, the registry shared as the database is. */
function pod(registry: RunWatcherRegistry) {
  const bus = new MemoryEventBus();
  const published = new PublishedEvents();
  const signals = new RunSignals(bus, registry, published);
  return { bus, published, signals };
}

const completed = (runId: string, rootRunId = runId): NewBusEvent => ({ type: 'run.completed', tenantId: 'ten_1', key: runId, payload: { rootRunId } });

/** Whether the watch wakes within `ms`. */
async function wakes(watch: RunWatch, ms: number): Promise<boolean> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), ms);
  const wake = await watch.next(abort.signal);
  clearTimeout(timer);
  return !abort.signal.aborted && wake.state;
}

const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('run signals across pods', () => {
  test('an event published on one pod reaches a reader on another, addressed to that pod alone', async () => {
    const registry = new MemoryRunWatcherRegistry();
    const a = pod(registry);
    const b = pod(registry);
    const watch = b.signals.watch('run_1');
    await tick(10);

    a.published.notify([completed('run_1')]);
    // The batch goes out after its gathering window; the broker's half is forwarding it.
    await tick(250);
    expect(a.bus.addressed.map((batch) => batch.podId)).toEqual([b.bus.podId]);
    await b.bus.signalTo(a.bus.addressed);
    expect(await wakes(watch, 500)).toBe(true);
    watch.close();
  });

  test('a reader is woken by a child of the run it follows', async () => {
    const registry = new MemoryRunWatcherRegistry();
    const a = pod(registry);
    const b = pod(registry);
    const watch = b.signals.watch('run_root');
    await tick(10);

    a.published.notify([completed('run_child', 'run_root')]);
    await tick(250);
    await b.bus.signalTo(a.bus.addressed);
    expect(await wakes(watch, 500)).toBe(true);
    watch.close();
  });

  test('with nobody following the run, nothing is sent, and a pod does not hear events published elsewhere', async () => {
    const registry = new MemoryRunWatcherRegistry();
    const a = pod(registry);
    const b = pod(registry);
    const watch = b.signals.watch('run_other');
    await tick(10);

    a.published.notify([completed('run_1')]);
    // Durably published straight onto b's bus, as a broker would carry it: b's
    // signals are for signals only, so its reader does not hear it.
    await b.bus.publish([completed('run_other')]);
    await tick(250);
    expect(a.bus.addressed).toEqual([]);
    expect(await wakes(watch, 300)).toBe(false);
    watch.close();
  });

  test('a run just started is not asked about: nobody can follow it yet', async () => {
    const lookups: string[][] = [];
    const registry = new MemoryRunWatcherRegistry();
    const counting: RunWatcherRegistry = {
      heartbeat: (podId, runIds, ttlMs) => registry.heartbeat(podId, runIds, ttlMs),
      release: (podId, runIds) => registry.release(podId, runIds),
      watchersElsewhere: (podId, runIds) => {
        lookups.push(runIds);
        return registry.watchersElsewhere(podId, runIds);
      },
      prune: () => registry.prune(),
    };
    const a = pod(counting);
    a.published.notify([{ type: 'run.created', tenantId: 'ten_1', key: 'run_new', payload: { rootRunId: 'run_new' } }]);
    a.published.notify([{ type: 'run.created', tenantId: 'ten_1', key: 'run_kid', payload: { rootRunId: 'run_new' } }]);
    await tick(10);
    expect(lookups).toEqual([['run_kid', 'run_new']]);
  });

  test('many events at once cost one lookup when nobody follows any, and still reach one that is followed', async () => {
    const registry = new MemoryRunWatcherRegistry();
    let lookups = 0;
    const counting: RunWatcherRegistry = {
      heartbeat: (podId, runIds, ttlMs) => registry.heartbeat(podId, runIds, ttlMs),
      release: (podId, runIds) => registry.release(podId, runIds),
      watchersElsewhere: (podId, runIds) => {
        lookups += 1;
        return registry.watchersElsewhere(podId, runIds);
      },
      prune: () => registry.prune(),
    };
    const a = pod(counting);
    const b = pod(counting);
    a.published.notify(Array.from({ length: 500 }, (_, i) => completed(`run_${i}`)));
    await tick(250);
    expect(lookups).toBe(1);
    expect(a.bus.addressed).toEqual([]);

    const watch = b.signals.watch('run_followed');
    await tick(10);
    lookups = 0;
    a.published.notify([...Array.from({ length: 50 }, (_, i) => completed(`run_more_${i}`)), completed('run_followed')]);
    await tick(250);
    expect(a.bus.addressed.map((batch) => batch.podId)).toEqual([b.bus.podId]);
    expect(a.bus.addressed[0]!.events.map((event) => event.key)).toEqual(['run_followed']);
    watch.close();
  });

  test('a watch whose registration failed is registered again soon, and reloads once it is', async () => {
    const registry = new MemoryRunWatcherRegistry();
    let failures = 1;
    const flaky: RunWatcherRegistry = {
      heartbeat: async (podId, runIds, ttlMs) => {
        if (failures-- > 0) throw new Error('database unavailable');
        await registry.heartbeat(podId, runIds, ttlMs);
      },
      release: (podId, runIds) => registry.release(podId, runIds),
      watchersElsewhere: (podId, runIds) => registry.watchersElsewhere(podId, runIds),
      prune: () => registry.prune(),
    };
    const b = pod(flaky);
    const watch = b.signals.watch('run_1');
    await tick(10);
    expect(await registry.watchersElsewhere('pod_other', ['run_1'])).toEqual([]);

    // Within the retry, well before the 2 s settle reload or the 10 s heartbeat.
    expect(await wakes(watch, 1_600)).toBe(true);
    expect(await registry.watchersElsewhere('pod_other', ['run_1'])).toEqual([b.bus.podId]);
    watch.close();
  });
});

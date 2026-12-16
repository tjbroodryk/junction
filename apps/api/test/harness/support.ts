import { FakeClock } from '../../src/kernel/fake-clock.js';
import { MemoryModelCatalog } from '../../src/harness/infrastructure/memory/memory-model-catalog.js';
import { memoryWorld } from '../../src/harness/testing/memory-world.js';
import { ScriptedModelCaller, type ScriptedTurn } from '../../src/harness/infrastructure/memory/scripted-model-caller.js';
import type { ResourceGate } from '../../src/harness/application/ports.js';
import type { ToolSender } from '../../src/harness/application/tool-hand-outs.js';
import type { TurnContextFetcher } from '../../src/plugins/application/turn-context-fetcher.js';
import type { PluginSpec } from '@junction/shared/v1';

export const TENANT = 'ten_test0000000000000000';

/**
 * The harness on the in-memory adapters with a scripted model and a clock a
 * test moves by hand. Everything the tests assert is a property of the
 * harness rather than of a double.
 */
/** A gate, or one built on the world's own clock. */
type GateOption = ResourceGate | ((clock: FakeClock) => ResourceGate);

export function world(
  turns: ScriptedTurn[] = [],
  options: {
    gate?: GateOption;
    plugins?: Record<string, PluginSpec>;
    toolSender?: ToolSender;
    toolLeaseMs?: number;
    contextFetcher?: TurnContextFetcher;
  } = {},
) {
  const clock = new FakeClock();
  const gate = typeof options.gate === 'function' ? options.gate(clock) : options.gate;
  const model = new ScriptedModelCaller(turns);
  const catalog = new MemoryModelCatalog([
    { id: 'primary' },
    { id: 'fallback' },
    { id: 'cheap' },
    { id: 'priced', provider: 'anthropic', synthetic: false, inputCostPerMTok: 3, outputCostPerMTok: 15 },
    { id: 'decider', capabilities: { tools: false, images: false, reasoning: false, system: false, structuredOnly: true } },
    { id: 'small', contextWindow: 8_000 },
    { id: 'big', contextWindow: 2_000_000 },
    { id: 'notools', capabilities: { tools: false, images: false, reasoning: false, system: true } },
    { id: 'freeform', capabilities: { tools: true, images: false, reasoning: false, system: true, structuredOutput: false } },
  ]);
  const built = memoryWorld({
    clock,
    model,
    catalog,
    gate,
    plugins: options.plugins,
    toolSender: options.toolSender,
    toolLeaseMs: options.toolLeaseMs,
    contextFetcher: options.contextFetcher,
  });
  return { ...built, clock, model, catalog };
}

export type World = ReturnType<typeof world>;

/** The value, or a failed test saying it was missing: what `!` would have assumed. */
export function must<T>(value: T | null | undefined, what = 'a value'): T {
  if (value === null || value === undefined) throw new Error(`expected ${what}`);
  return value;
}

/** A run's frames without its compaction checks, for tests about something else. */
export async function stepFrames(w: World, runId: string) {
  return (await w.store.listFrames(runId)).filter((frame) => frame.kind !== 'agent.compact');
}

/** Lets every pending wake run, then reads the run back. */
export async function settled(w: World, runId: string) {
  await w.scheduler.settle();
  const run = await w.store.getRun(runId);
  if (!run) throw new Error(`run ${runId} vanished`);
  return run;
}

/** Moves the clock to the next scheduled wake and settles. */
export async function tickTo(w: World, runId: string) {
  const due = w.scheduler.nextDueAt();
  if (due) w.clock.set(due);
  return settled(w, runId);
}

export function readFileTool() {
  return {
    type: 'direct' as const,
    name: 'read_file',
    description: 'Reads a file.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
      additionalProperties: false,
    },
  };
}

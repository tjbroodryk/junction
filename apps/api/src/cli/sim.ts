import { RUN_PRIORITY, type Interrupt as WireInterrupt, type ProcessDefinition } from '@junction/shared/v1';
import type { Interrupt } from '../harness/domain/interrupt.js';
import type { Run } from '../harness/domain/run.js';
import type { BusEvent } from '../event-bus/domain/bus-event.js';
import { MemoryEventBus } from '../event-bus/infrastructure/memory/memory-event-bus.js';
import { memoryWorld } from '../harness/testing/memory-world.js';
import { frameToWire, interruptToWire, runToWire } from '../harness/interface/wire.js';
import { InteractiveResolver, resolverFrom } from './resolve.js';
import { bool, json, num, str, type Parsed } from './args.js';
import { definitionFrom } from './definitions.js';
import { bold, cyan, dim, frameLine, interruptLine, print, runLine, statusColour } from './render.js';

const TENANT = 'ten_cli000000000000000000';

/**
 * Runs the harness as one pod, offline.
 *
 * Real orchestrators, real executors, the real AI SDK stream path, the real
 * interrupt service — on in-memory tables, with the synthetic provider in
 * place of a network. What it proves is the harness; what it cannot prove is
 * Postgres. Interrupts are resolved by flags, or by you with `--interactive`.
 */
export async function sim(kind: string, parsed: Parsed): Promise<void> {
  const definition = await definitionFrom(kind, parsed);
  const input = await json<unknown>(parsed.flags, 'input', kind === 'workflow' ? { channel: 'web', text: 'My order never arrived.' } : { prompt: str(parsed.flags, 'prompt', 'Read the README and tell me what this is.') });
  const resolver = await resolverFrom(parsed);
  const bus = new MemoryEventBus();
  const timeline = new Timeline(bus);
  const w = memoryWorld({ bus });

  if (bool(parsed.flags, 'print-definition')) print(JSON.stringify(definition, null, 2));

  print(`${bold('sim')} ${dim(kind)} ${dim(`model=${(definition as { model?: string }).model ?? '-'}`)}`);
  const startedAt = Date.now();
  const { run } = await w.runs.start({ tenantId: TENANT, definition: definition as ProcessDefinition, input, priority: RUN_PRIORITY.max });
  print(runLine(runToWire(run)));

  // Run until it stops needing anything we can give it.
  for (let round = 0; round < num(parsed.flags, 'max-rounds', 50); round += 1) {
    await w.scheduler.settle();
    const current = (await w.store.getRun(run.id)) as Run;
    if (['completed', 'failed', 'cancelled'].includes(current.status)) break;

    const open = await w.interrupts.openUnderRoot(TENANT, run.id);
    if (open.length === 0) {
      // A timer or a retry: move the clock the harness is already waiting on.
      const next = w.scheduler.nextDueAt();
      if (!next) break;
      const wait = Math.max(0, next.getTime() - Date.now());
      print(dim(`  waiting ${Math.round(wait / 1000)}s for the next wake…`));
      await new Promise((resolve) => setTimeout(resolve, Math.min(wait, 60_000)));
      await w.scheduler.tick();
      continue;
    }

    let resolved = 0;
    for (const interrupt of open) {
      const resolution = await resolver.resolve(interruptToWire(interrupt));
      if (!resolution) continue;
      await w.interrupts.resolve(TENANT, interrupt.id, resolution, 'cli');
      resolved += 1;
    }
    if (resolved === 0) {
      print(dim('  nothing the cli can resolve; stopping'));
      break;
    }
  }

  if (resolver instanceof InteractiveResolver) resolver.close();
  await bus.settle();

  const final = (await w.store.getRun(run.id)) as Run;
  print();
  print(bold('frames'));
  for (const frame of await w.store.listFrames(run.id)) print(frameLine(frameToWire(frame)));
  for (const child of await w.store.listChildRuns(run.id)) {
    print(`  ${dim('child')} ${runLine(runToWire(child))}`);
    for (const frame of await w.store.listFrames(child.id)) print(`  ${frameLine(frameToWire(frame))}`);
  }
  print();
  print(bold('interrupts'));
  for (const interrupt of await allInterrupts(w, run.id)) print(interruptLine(interruptToWire(interrupt)));
  print();
  if (final.conversationId && bool(parsed.flags, 'transcript')) {
    print(bold('transcript'));
    for (const message of await w.transcript.messages(final.conversationId)) {
      print(`  ${cyan(message.role.padEnd(9))} ${summarise(message.parts)}`);
    }
    print();
  }
  print(`${bold('result')} ${statusColour(final.status)} in ${Date.now() - startedAt}ms, ${timeline.modelCalls} model turn(s)`);
  if (final.output !== null && final.output !== undefined) print(dim(JSON.stringify(final.output, null, 2)));
  if (final.error) print(`${bold('error')} ${final.error.kind}: ${final.error.message}`);
  process.exit(final.status === 'completed' ? 0 : 1);
}

async function allInterrupts(w: ReturnType<typeof memoryWorld>, runId: string): Promise<Interrupt[]> {
  const state = await w.store.loadRunState(runId);
  const own = state?.interrupts ?? [];
  const children = await w.store.listChildRuns(runId);
  const nested = await Promise.all(children.map((child) => allInterrupts(w, child.id)));
  return [...own, ...nested.flat()];
}

function summarise(parts: { type: string }[]): string {
  return parts
    .map((part) => {
      if (part.type === 'text') return JSON.stringify((part as unknown as { text: string }).text.slice(0, 80));
      if (part.type.startsWith('tool-')) {
        const tool = part as { type: string; state?: string; toolCallId: string };
        return `${tool.type}[${tool.state}]`;
      }
      return part.type;
    })
    .join(' ');
}

/** Prints what the harness publishes as it happens, so a stall is visible as a stall. */
class Timeline {
  modelCalls = 0;
  private readonly startedAt = Date.now();

  constructor(bus: MemoryEventBus) {
    bus.subscribe({ name: 'cli-timeline', delivery: 'broadcast', topics: ['run.*', 'interrupt.*'], handle: (event) => this.print(event) });
  }

  private print(event: BusEvent): void {
    const payload = event.payload;
    const [subject, verb = ''] = event.type.split('.');
    if (subject === 'run') {
      if (verb === 'created') return;
      this.line(`${dim(Number(payload.depth) > 0 ? '  ↳ ' : '')}run ${String(payload.runId)} ${statusColour(verb)}`);
      if (verb === 'completed') this.modelCalls += Number(payload.turnsCompleted);
      return;
    }
    if (verb === 'opened') {
      const opened = {
        id: payload.interruptId,
        runId: payload.runId,
        kind: payload.kind,
        status: payload.status,
        payload: payload.payload,
        dueAt: payload.dueAt,
      } as unknown as WireInterrupt;
      this.line(`${dim('opened')} ${interruptLine(opened).trim()}`);
      return;
    }
    this.line(`${statusColour(verb)} ${String(payload.kind)} ${dim(String(payload.interruptId))}`);
  }

  private line(text: string): void {
    print(`${dim(`+${String(Date.now() - this.startedAt).padStart(5)}ms`)} ${text}`);
  }
}

import * as readline from 'node:readline/promises';
import type { Interrupt as WireInterrupt } from '@junction/shared/v1';
import { bool, json, str, type Parsed } from './args.js';
import { bold, dim, interruptLine, print, yellow } from './render.js';

/** How the CLI resolves what a run asks for: scripted from flags, or by asking you. */
export interface Resolver {
  resolve(interrupt: WireInterrupt): Promise<Record<string, unknown> | null>;
}

export async function resolverFrom(parsed: Parsed): Promise<Resolver> {
  if (bool(parsed.flags, 'interactive')) return new InteractiveResolver();
  return new ScriptedResolver({
    toolOutput: await json<unknown>(parsed.flags, 'tool-output', { ok: true, note: 'resolved by the junction cli' }),
    approve: !bool(parsed.flags, 'deny'),
    humanInput: await json<unknown>(parsed.flags, 'input', { decision: 'yes' }),
    toolOutcome: (str(parsed.flags, 'tool-outcome', 'success') as 'success' | 'error' | 'denied') ?? 'success',
  });
}

/** Resolves every interrupt the same way, which is what a load test wants. */
export class ScriptedResolver implements Resolver {
  constructor(
    private readonly script: { toolOutput: unknown; approve: boolean; humanInput: unknown; toolOutcome: 'success' | 'error' | 'denied' },
  ) {}

  async resolve(interrupt: WireInterrupt): Promise<Record<string, unknown> | null> {
    switch (interrupt.kind) {
      case 'tool_call':
        if (interrupt.payload.awaitingApproval === true) return null;
        return this.script.toolOutcome === 'success'
          ? { outcome: 'success', output: this.script.toolOutput }
          : this.script.toolOutcome === 'error'
            ? { outcome: 'error', errorText: 'the cli was told to fail this tool' }
            : { outcome: 'denied', reason: 'the cli was told to deny this tool' };
      case 'approval':
        return { approved: this.script.approve, reason: this.script.approve ? undefined : 'denied by the cli' };
      case 'human_input':
        return { value: this.script.humanInput };
      case 'event':
        return { payload: { fromCli: true } };
      default:
        return null;
    }
  }
}

/** Asks on stdin. The way to feel what a reviewer sees. */
export class InteractiveResolver implements Resolver {
  private readonly rl = readline.createInterface({ input: process.stdin, output: process.stdout });

  async resolve(interrupt: WireInterrupt): Promise<Record<string, unknown> | null> {
    print(yellow('\nThe run is waiting on:'));
    print(interruptLine(interrupt));
    switch (interrupt.kind) {
      case 'tool_call': {
        if (interrupt.payload.awaitingApproval === true) return null;
        const raw = await this.rl.question(`${bold('tool output')} as JSON ${dim('(empty for {"ok":true}, "!" for an error)')}: `);
        if (raw.trim() === '!') return { outcome: 'error', errorText: 'operator reported an error' };
        return { outcome: 'success', output: raw.trim() === '' ? { ok: true } : JSON.parse(raw) };
      }
      case 'approval': {
        const raw = await this.rl.question(`${bold('approve?')} ${dim('[y/N]')}: `);
        const approved = /^y/i.test(raw.trim());
        return { approved, ...(approved ? {} : { reason: 'denied by operator' }) };
      }
      case 'human_input': {
        const raw = await this.rl.question(`${bold('your answer')} ${dim('(text or JSON)')}: `);
        let value: unknown = raw;
        try {
          value = JSON.parse(raw);
        } catch {
          // plain text is a fine answer
        }
        return { value };
      }
      case 'event': {
        const raw = await this.rl.question(`${bold('event payload')} as JSON ${dim('(empty for {})')}: `);
        return { payload: raw.trim() === '' ? {} : JSON.parse(raw) };
      }
      default:
        return null;
    }
  }

  close(): void {
    this.rl.close();
  }
}

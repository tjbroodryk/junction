import type { Frame as WireFrame, Interrupt as WireInterrupt, Run as WireRun } from '@junction/shared/v1';

const useColour = process.stdout.isTTY && process.env.NO_COLOR === undefined;
const paint = (code: number) => (text: string) => (useColour ? `\u001b[${code}m${text}\u001b[0m` : text);
export const dim = paint(2);
export const bold = paint(1);
export const green = paint(32);
export const yellow = paint(33);
export const red = paint(31);
export const cyan = paint(36);

export function statusColour(status: string): string {
  switch (status) {
    case 'completed':
    case 'resolved':
      return green(status);
    case 'failed':
    case 'expired':
      return red(status);
    case 'waiting':
    case 'retry_wait':
    case 'open':
      return yellow(status);
    case 'cancelled':
      return dim(status);
    default:
      return cyan(status);
  }
}

export function runLine(run: WireRun): string {
  const error = run.error ? red(` ${run.error.kind}: ${run.error.message}`) : '';
  return `${bold(run.id)} ${dim(`${run.processKind}:${run.processName}`)} ${statusColour(run.status)} ${dim(`turns=${run.turnsCompleted} depth=${run.depth}`)}${error}`;
}

export function frameLine(frame: WireFrame): string {
  const error = frame.error ? dim(` (${frame.error.kind}: ${truncate(frame.error.message, 80)})`) : '';
  const attempt = frame.attempt > 1 ? dim(` attempt ${frame.attempt}`) : '';
  return `  ${dim(`#${frame.seq}`)} ${frame.key.padEnd(28)} ${frame.kind.padEnd(16)} ${statusColour(frame.status)}${attempt}${error}`;
}

export function interruptLine(interrupt: WireInterrupt): string {
  const what =
    interrupt.kind === 'tool_call'
      ? `${String(interrupt.payload.toolName)}(${truncate(JSON.stringify(interrupt.payload.input), 60)})${interrupt.payload.awaitingApproval ? dim(' awaiting approval') : ''}`
      : interrupt.kind === 'approval'
        ? `${String(interrupt.payload.subject)} ${String(interrupt.payload.toolName)}`
        : interrupt.kind === 'sub_run'
          ? `child ${String(interrupt.payload.childRunId)}`
          : interrupt.kind === 'human_input'
            ? String(interrupt.payload.prompt)
            : truncate(JSON.stringify(interrupt.payload), 60);
  return `  ${bold(interrupt.id)} ${interrupt.kind.padEnd(14)} ${statusColour(interrupt.status)} ${dim(`run=${interrupt.runId}`)} ${what}`;
}

export function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export function print(line = ''): void {
  process.stdout.write(`${line}\n`);
}

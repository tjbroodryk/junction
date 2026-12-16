import { InterruptKeys, type Interrupt, type InterruptHold, type NewInterrupt } from '../domain/interrupt.js';
import type { Run } from '../domain/run.js';
import { childRunIdFor, childSpec, type ChildTool } from '../domain/tools.js';
import type { ChildRunStarter } from './interrupt.service.js';

export interface ToolChildCall {
  run: Run;
  frameId: string | null;
  toolCallId: string;
  tool: ChildTool;
  input: unknown;
  outputSchema?: Record<string, unknown>;
  context?: Record<string, unknown>;
  dueAt?: Date | null;
  /** Held for the child's life, settled when the `sub_run` closes. */
  hold?: InterruptHold;
}

/**
 * Opens the `sub_run` for an agent or workflow tool and starts its child.
 *
 * Its own module because two callers need it and one of them is the service
 * the other depends on: `ToolInvoker` for an unguarded call, and the
 * `tool.approved` step once an approved call has its resources. A `sub_run`
 * that already existed was started by an earlier attempt, so its child is
 * not started again.
 */
export async function startToolChild(
  open: (inputs: Omit<NewInterrupt, 'id'>[]) => Promise<Interrupt[]>,
  children: ChildRunStarter,
  call: ToolChildCall,
): Promise<Interrupt> {
  const subRun = await openToolChild(open, call);
  if (subRun.status === 'open') await startChildOf(children, call, subRun);
  return subRun;
}

/**
 * The `sub_run` alone, its child not started: an approved call that still
 * has its resources to claim. It stands for the call meanwhile, so the
 * orchestrator waits on it as it would on the child.
 */
export async function openToolChild(
  open: (inputs: Omit<NewInterrupt, 'id'>[]) => Promise<Interrupt[]>,
  call: ToolChildCall,
  claims?: NewInterrupt['claims'],
): Promise<Interrupt> {
  const [subRun] = await open([
    {
      runId: call.run.id,
      rootRunId: call.run.rootRunId,
      tenantId: call.run.tenantId,
      frameId: call.frameId,
      kind: 'sub_run',
      key: InterruptKeys.subRun(call.toolCallId),
      payload: {
        childRunId: childRunIdFor(call.run, call.toolCallId),
        toolCallId: call.toolCallId,
        toolName: call.tool.name,
        ...(claims ? { awaitingAdmission: true } : {}),
        ...call.context,
      },
      ...(call.hold ? { hold: call.hold } : {}),
      ...(claims ? { claims } : {}),
      dueAt: call.dueAt ?? null,
    },
  ]);
  if (!subRun) throw new Error(`sub_run interrupt for ${call.toolCallId} was not opened`);
  return subRun;
}

/** Starts the child a `sub_run` stands for. Idempotent on the child's id. */
export async function startChildOf(children: ChildRunStarter, call: ToolChildCall, subRun: Interrupt): Promise<void> {
  const childRunId = childRunIdFor(call.run, call.toolCallId);
  await children.startChild(call.run, { childRunId, parentInterruptId: subRun.id, ...childSpec(call.run, call.tool, call.input, call.outputSchema) });
}

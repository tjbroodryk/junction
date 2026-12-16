import { Body, Controller, Delete, Get, Headers, HttpCode, Param, Post, Put, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import type {
  ApprovalOverride,
  RunApprovals,
  SetRunApprovalsResult,
  CancelRunBody,
  Frame as WireFrame,
  Interrupt as WireInterrupt,
  ProcessKind,
  ReplayRunBody,
  Run as WireRun,
  RunDetail,
  RunStatus,
  StartRunBody,
  StartRunsBody,
  StartRunsResult,
} from '@junction/shared/v1';
import { PROCESS_KINDS, START_BATCH_MAX } from '@junction/shared/v1';
import { InvariantViolation, NotFound } from '../../kernel/index.js';
import type { TenantContext } from '../../tenancy/domain/caller.js';
import { CurrentTenant } from '../../tenancy/interface/current-caller.decorator.js';
import { RequireAccess } from '../../tenancy/interface/access.decorator.js';
import { ApprovalOverrides } from '../application/approvals.js';
import { InterruptService } from '../application/interrupt.service.js';
import { RunService } from '../application/run.service.js';
import { RunChunkReader } from '../application/run-chunk.reader.js';
import type { Run } from '../domain/run.js';
import { clientSignal, writeSse } from './sse.js';
import { RunEventReader } from './run-event.reader.js';
import { frameToWire, interruptToWire, runDetailToWire, runToWire } from './wire.js';

/**
 * Runs: start one, watch it, resolve what it asks for, stop it, do it again.
 *
 * The one surface every process kind shares. An agent, a workflow and a bare
 * tool are started with the same body, listed with the same filters and
 * cancelled with the same call; what differs is the `definition`.
 */
@Controller('runs')
export class RunsController {
  constructor(
    private readonly runs: RunService,
    private readonly interrupts: InterruptService,
    private readonly stream: RunChunkReader,
    private readonly tree: RunEventReader,
    private readonly overrides: ApprovalOverrides,
  ) {}

  /**
   * 201 with a new run. With an idempotency key (`idempotencyKey`, or the
   * `Idempotency-Key` header) already used for the same request: 200 with
   * that run and `Idempotent-Replayed: true`. Used for a different request: 409.
   */
  @Post()
  @HttpCode(201)
  @RequireAccess('tenant')
  async start(
    @CurrentTenant() tenant: TenantContext,
    @Body() body: StartRunBody,
    @Headers('idempotency-key') keyHeader: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ): Promise<RunDetail> {
    if (!body || typeof body !== 'object' || !body.definition || typeof body.definition !== 'object') {
      throw new InvariantViolation('A run needs a `definition`: the agent, workflow or tool to run.');
    }
    if (keyHeader !== undefined && body.idempotencyKey !== undefined && keyHeader !== body.idempotencyKey) {
      throw new InvariantViolation('The `Idempotency-Key` header and the body\'s `idempotencyKey` differ; send one, or the same in both.');
    }
    const { run, created } = await this.runs.start({
      tenantId: tenant.tenantId.value,
      definition: body.definition,
      input: body.input,
      conversationId: body.conversationId,
      groupKey: body.groupKey,
      idempotencyKey: body.idempotencyKey ?? (keyHeader || undefined),
      trigger: body.trigger,
      priority: body.priority,
      metadata: body.metadata,
      toolQueue: body.toolQueue,
    });
    if (!created) {
      res.status(200);
      res.setHeader('idempotent-replayed', 'true');
    }
    return this.detail(run);
  }

  /** Many runs of one definition, as `start` each: the definition sent, checked and stored once, the runs written together. */
  @Post('batch')
  @HttpCode(201)
  @RequireAccess('tenant')
  async startMany(@CurrentTenant() tenant: TenantContext, @Body() body: StartRunsBody): Promise<StartRunsResult> {
    if (!body || typeof body !== 'object' || !body.definition || typeof body.definition !== 'object') {
      throw new InvariantViolation('A batch needs a `definition`: the agent, workflow or tool every run in it runs.');
    }
    if (!Array.isArray(body.runs) || body.runs.length === 0 || body.runs.length > START_BATCH_MAX) {
      throw new InvariantViolation(`\`runs\` is a list of 1–${START_BATCH_MAX} runs, each its own \`input\`.`);
    }
    const started = await this.runs.startMany({
      tenantId: tenant.tenantId.value,
      definition: body.definition,
      groupKey: body.groupKey,
      trigger: body.trigger,
      priority: body.priority,
      metadata: body.metadata,
      toolQueue: body.toolQueue,
      runs: body.runs.map((one) => ({ input: one?.input, idempotencyKey: one?.idempotencyKey, metadata: one?.metadata })),
    });
    return { runs: started.map(({ run, created }) => ({ run: runToWire(run), created })) };
  }

  @Get()
  @RequireAccess('tenant')
  async list(
    @CurrentTenant() tenant: TenantContext,
    @Query('status') status?: string,
    @Query('limit') limit?: string,
    @Query('process') processName?: string,
    @Query('kind') kind?: string,
  ): Promise<WireRun[]> {
    const statuses = status ? (status.split(',').map((s) => s.trim()) as RunStatus[]) : undefined;
    if (kind !== undefined && !(PROCESS_KINDS as readonly string[]).includes(kind)) {
      throw new InvariantViolation(`\`kind\` is one of ${PROCESS_KINDS.join(', ')}.`);
    }
    const runs = await this.runs.list(tenant.tenantId.value, {
      status: statuses,
      ...(processName ? { processName } : {}),
      ...(kind ? { processKind: kind as ProcessKind } : {}),
      limit: limit ? Math.min(200, Math.max(1, Number(limit) || 50)) : 50,
    });
    return runs.map(runToWire);
  }

  @Get(':id')
  @RequireAccess('tenant')
  async get(@CurrentTenant() tenant: TenantContext, @Param('id') id: string): Promise<RunDetail> {
    return this.detail(await this.runs.get(tenant.tenantId.value, id));
  }

  /** The run log: every step, in order, with its attempts and outcome. */
  @Get(':id/frames')
  @RequireAccess('tenant')
  async frames(@CurrentTenant() tenant: TenantContext, @Param('id') id: string): Promise<WireFrame[]> {
    return (await this.runs.frames(tenant.tenantId.value, id)).map(frameToWire);
  }

  @Get(':id/children')
  @RequireAccess('tenant')
  async children(@CurrentTenant() tenant: TenantContext, @Param('id') id: string): Promise<WireRun[]> {
    return (await this.runs.children(tenant.tenantId.value, id)).map(runToWire);
  }

  /**
   * What is blocking this run — including everything blocking anything under
   * it. An approval three sub-agents down shows up here, which is the whole
   * reason a caller watching the root does not have to walk the tree.
   */
  @Get(':id/interrupts')
  @RequireAccess('tenant')
  async interruptsOf(
    @CurrentTenant() tenant: TenantContext,
    @Param('id') id: string,
    @Query('status') status?: string,
  ): Promise<WireInterrupt[]> {
    const run = await this.runs.get(tenant.tenantId.value, id);
    const open = await this.interrupts.openUnderRoot(tenant.tenantId.value, run.rootRunId);
    const scoped = run.id === run.rootRunId ? open : open.filter((interrupt) => interrupt.runId === run.id || belongsUnder(interrupt.runId, run.id));
    if (status && status !== 'open') return [];
    return scoped.map(interruptToWire);
  }

  @Post(':id/cancel')
  @RequireAccess('tenant')
  async cancel(@CurrentTenant() tenant: TenantContext, @Param('id') id: string, @Body() body: CancelRunBody): Promise<WireRun> {
    return runToWire(await this.runs.cancel(tenant.tenantId.value, id, body?.reason ?? 'cancelled by caller'));
  }

  /** The approval overrides the run's tree is under: its own and its conversation's. */
  @Get(':id/approvals')
  @RequireAccess('tenant')
  async approvals(@CurrentTenant() tenant: TenantContext, @Param('id') id: string): Promise<{ rootRunId: string; approvals: RunApprovals | null }> {
    return this.overrides.forRun(tenant.tenantId.value, id);
  }

  /**
   * Which tools ask first, from now on, for the run's root and everything
   * under it. Replaces the tree's override; approvals waiting on a tool it
   * allows are approved, and listed.
   */
  @Put(':id/approvals')
  @RequireAccess('tenant')
  async setApprovals(@CurrentTenant() tenant: TenantContext, @Param('id') id: string, @Body() body: ApprovalOverride): Promise<SetRunApprovalsResult> {
    return this.overrides.setForRun(tenant.tenantId.value, id, body ?? {});
  }

  /** Back to the definition's rules, and the conversation's override. What was approved stays approved. */
  @Delete(':id/approvals')
  @RequireAccess('tenant')
  async clearApprovals(@CurrentTenant() tenant: TenantContext, @Param('id') id: string): Promise<SetRunApprovalsResult> {
    return this.overrides.setForRun(tenant.tenantId.value, id, null);
  }

  /** A new run that begins after frame `fromSeq` of this one. */
  @Post(':id/replay')
  @HttpCode(201)
  @RequireAccess('tenant')
  async replay(@CurrentTenant() tenant: TenantContext, @Param('id') id: string, @Body() body: ReplayRunBody): Promise<RunDetail> {
    if (!body || typeof body.fromSeq !== 'number') throw new InvariantViolation('`fromSeq` is required.');
    return this.detail(await this.runs.replayFrom(tenant.tenantId.value, id, body.fromSeq, body.definition));
  }

  /** The run's model output as an AI SDK UI message stream. Resumable with `Last-Event-ID`. */
  @Get(':id/stream')
  @RequireAccess('tenant')
  async streamRun(
    @CurrentTenant() tenant: TenantContext,
    @Param('id') id: string,
    @Headers('last-event-id') lastEventId: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    await this.runs.get(tenant.tenantId.value, id);
    await writeSse(res, this.stream.follow(id, { after: lastEventId ?? null, signal: clientSignal(res) }));
  }

  /**
   * The run and everything under it, as it happens: a snapshot, then every
   * change to a run, step or interrupt in the tree, and model output as it
   * streams. What `junction.runs.attach` reads. A reconnect starts with a
   * fresh snapshot rather than resuming, so nothing is ever missed.
   */
  @Get(':id/events')
  @RequireAccess('tenant')
  async events(@CurrentTenant() tenant: TenantContext, @Param('id') id: string, @Res() res: Response): Promise<void> {
    await this.runs.get(tenant.tenantId.value, id);
    await writeSse(res, this.tree.follow(id, { signal: clientSignal(res) }), { uiMessageStream: false });
  }

  /**
   * The run once it has finished, or as it stands after `timeoutMs` (default
   * 30 000, at most 60 000): ask again until it has. Wakes only on the run's
   * own status, so it costs a read per change of that, where `events` reads
   * the whole tree on every step. For a caller with nothing to resolve.
   */
  @Get(':id/wait')
  @RequireAccess('tenant')
  async wait(@CurrentTenant() tenant: TenantContext, @Param('id') id: string, @Query('timeoutMs') timeoutMs: string | undefined, @Res({ passthrough: true }) res: Response): Promise<RunDetail> {
    await this.runs.get(tenant.tenantId.value, id);
    const wanted = timeoutMs === undefined ? 30_000 : Number(timeoutMs);
    if (!Number.isFinite(wanted) || wanted < 0) throw new InvariantViolation('`timeoutMs` is a number of milliseconds.');
    const run = await this.tree.untilEnded(id, { timeoutMs: Math.min(wanted, 60_000), signal: clientSignal(res) });
    if (!run) throw new NotFound('run', id);
    return this.detail(run);
  }

  private async detail(run: Run): Promise<RunDetail> {
    return runDetailToWire(run, await this.runs.isPaused(run));
  }
}

// The root query already scopes to the tree; narrowing to a subtree would
// need parent links on the interrupt. Until then a non-root run reports its
// own open interrupts and the whole tree is read from the root.
function belongsUnder(_runId: string, _ancestorId: string): boolean {
  return false;
}

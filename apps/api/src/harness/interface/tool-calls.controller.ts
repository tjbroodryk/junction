import { Body, Controller, HttpCode, Param, Post, Res } from '@nestjs/common';
import type { LeaseToolCallsBody, LeaseToolCallsResult, RenewToolCallBody, RenewToolCallResult } from '@junction/shared/v1';
import type { Response } from 'express';
import { InvariantViolation } from '../../kernel/index.js';
import type { Caller, TenantContext } from '../../tenancy/domain/caller.js';
import { CurrentCaller, CurrentTenant } from '../../tenancy/interface/current-caller.decorator.js';
import { RequireAccess } from '../../tenancy/interface/access.decorator.js';
import { LEASE_LIMITS, ToolHandOuts } from '../application/tool-hand-outs.js';
import { ToolLeases } from '../application/tool-leases.js';
import { queueNameProblem } from '../domain/tool-queue.js';
import { toolWorkToWire } from './wire.js';

const DEFAULT_WAIT_MS = 20_000;
const MAX_WAIT_MS = 30_000;

/**
 * Workers' side of queued tool calls: take some, and keep them while they
 * run. Results go through `POST /v1/interrupts/{id}/resolve` like any other,
 * naming the call's tenant in `Junction-Tenant`.
 */
@Controller('tool-calls')
export class ToolCallsController {
  constructor(
    private readonly leases: ToolLeases,
    private readonly handOuts: ToolHandOuts,
  ) {}

  /**
   * Calls waiting on any of the queues, leased to the worker; waits up to
   * `waitMs` for one when none is. A queue is the install's: without
   * `Junction-Tenant` the lease is of every tenant's calls on it, each naming
   * its tenant to resolve with; with it, that tenant's alone.
   */
  @Post('lease')
  @HttpCode(200)
  @RequireAccess('either')
  async lease(@CurrentCaller() caller: Caller, @Body() body: LeaseToolCallsBody, @Res({ passthrough: true }) response: Response): Promise<LeaseToolCallsResult> {
    if (!Array.isArray(body?.queues) || body.queues.length === 0 || body.queues.length > LEASE_LIMITS.maxQueues) {
      throw new InvariantViolation(`\`queues\` is a list of 1–${LEASE_LIMITS.maxQueues} queue names.`);
    }
    for (const queue of body.queues) {
      const problem = queueNameProblem(queue);
      if (problem) throw new InvariantViolation(problem);
    }
    if (body.tools !== undefined && (!Array.isArray(body.tools) || body.tools.some((tool) => typeof tool !== 'string'))) {
      throw new InvariantViolation('`tools` is a list of tool names.');
    }
    if (body.order !== undefined && body.order !== 'priority' && body.order !== 'listed') {
      throw new InvariantViolation('`order` is `priority` or `listed`.');
    }
    const request = {
      tenantId: caller.kind === 'tenant' ? caller.tenantId.value : null,
      // A Set keeps the order they came in, which `listed` reads.
      queues: [...new Set(body.queues)],
      order: body.order ?? 'priority',
      tools: body.tools ?? null,
      max: bounded(body.max, LEASE_LIMITS.defaultCalls, 1, LEASE_LIMITS.maxCalls),
      leaseMs: bounded(body.leaseMs, LEASE_LIMITS.defaultLeaseMs, 1_000, LEASE_LIMITS.maxLeaseMs),
    };
    // The worker hanging up mid-wait, where the runtime says so: Node closes
    // the response unfinished. Bun says nothing, which is why the SDK never
    // hangs up on a lease; a client that does anyway leaves what it was
    // given leased until the lease lapses.
    const gone = new AbortController();
    response.on('close', () => {
      if (!response.writableFinished) gone.abort();
    });
    const calls = await this.leases.lease(request, bounded(body.waitMs, DEFAULT_WAIT_MS, 0, MAX_WAIT_MS), gone.signal);
    return { calls: calls.map(toolWorkToWire) };
  }

  /** Keeps a call this worker has, for a call that runs longer than its lease. */
  @Post(':interruptId/renew')
  @HttpCode(200)
  @RequireAccess('tenant')
  async renew(@CurrentTenant() tenant: TenantContext, @Param('interruptId') interruptId: string, @Body() body: RenewToolCallBody = {}): Promise<RenewToolCallResult> {
    const leaseMs = bounded(body?.leaseMs, LEASE_LIMITS.defaultLeaseMs, 1_000, LEASE_LIMITS.maxLeaseMs);
    const until = await this.handOuts.renew(tenant.tenantId.value, interruptId, leaseMs);
    return { held: until !== null, leaseUntil: until?.toISOString() ?? null };
  }
}

function bounded(value: unknown, fallback: number, min: number, max: number): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new InvariantViolation(`Expected a number, not ${JSON.stringify(value)}.`);
  return Math.min(max, Math.max(min, Math.floor(value)));
}

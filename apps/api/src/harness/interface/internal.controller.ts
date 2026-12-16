import { timingSafeEqual } from 'node:crypto';
import { Body, Controller, Headers, HttpCode, Inject, Logger, NotFoundException, Post, Res, UnauthorizedException } from '@nestjs/common';
import type { Response } from 'express';
import { RequireAccess } from '../../tenancy/interface/access.decorator.js';
import { INTERNAL_OPTIONS, PushedWork, type InternalOptions } from '../application/pushed-work.js';
import { PodStopping } from '../domain/errors.js';
import { parseWakeMessage } from '../domain/wake.js';

/**
 * Where pushed work arrives: the advance, drain and sweep a scheduler, a
 * broker, a queue or a cron asks for, each as an HTTP request with a
 * deadline. Every runtime can send an HTTP request, which is what makes
 * these the one surface the push scheduler needs. `events` takes any of the
 * three by its body, for a sender that has one address (a Knative Trigger,
 * Lambda's pass-through, Cloud Tasks).
 *
 * Authenticated by `JUNCTION_INTERNAL_TOKEN`, as `x-junction-token` or the
 * body's `token`, never by the service key: this is the platform calling itself.
 * A pod that is shutting down answers 503, which every sender retries
 * elsewhere.
 *
 * The answers are this endpoint's own, written here rather than raised as
 * domain errors: the senders read a status and a retry-after, not a body.
 */
@Controller('internal')
export class InternalController {
  private readonly logger = new Logger(InternalController.name);

  constructor(
    private readonly work: PushedWork,
    @Inject(INTERNAL_OPTIONS) private readonly options: InternalOptions,
  ) {}

  @Post('advance')
  @RequireAccess('public')
  @HttpCode(200)
  async advance(@Body() body: unknown, @Headers() headers: Record<string, string | undefined>, @Res() res: Response): Promise<void> {
    await this.handle({ ...(body as object), kind: 'advance' }, headers, res);
  }

  @Post('drain')
  @RequireAccess('public')
  @HttpCode(200)
  async drain(@Body() body: unknown, @Headers() headers: Record<string, string | undefined>, @Res() res: Response): Promise<void> {
    await this.handle({ ...(body as object), kind: 'drain' }, headers, res);
  }

  @Post('sweep')
  @RequireAccess('public')
  @HttpCode(200)
  async sweep(@Body() body: unknown, @Headers() headers: Record<string, string | undefined>, @Res() res: Response): Promise<void> {
    await this.handle({ ...(body as object), kind: 'sweep' }, headers, res);
  }

  @Post('wake')
  @RequireAccess('public')
  @HttpCode(200)
  async wake(@Body() body: unknown, @Headers() headers: Record<string, string | undefined>, @Res() res: Response): Promise<void> {
    await this.handle(body, headers, res);
  }

  private async handle(body: unknown, headers: Record<string, string | undefined>, res: Response): Promise<void> {
    if (!this.options.token) throw new NotFoundException();
    const message = parseWakeMessage(body);
    if (!this.authentic(headers['x-junction-token'] ?? message?.token)) throw new UnauthorizedException();
    if (!message) {
      res.status(400).json({ error: 'a wake is { kind: advance, runId } | { kind: drain, resourceKey } | { kind: sweep }' });
      return;
    }
    const deadline = deadlineOf(headers['x-junction-deadline'], this.options.requestDeadlineMs);
    if (this.work.tooLate(message, deadline)) {
      res.status(400).json({ error: `a deadline under the advance budget (${this.work.advanceBudgetMs}ms) leaves no time for a step` });
      return;
    }
    try {
      res.status(200).json(await this.work.run(message, deadline));
    } catch (error) {
      if (error instanceof PodStopping) {
        res.status(503).setHeader('retry-after', '1').json({ error: 'this pod is shutting down' });
        return;
      }
      this.logger.error(`internal ${message.kind} failed: ${String(error)}`);
      res.status(500).json({ error: String(error) });
    }
  }

  private authentic(presented: string | undefined): boolean {
    const expected = this.options.token;
    if (!expected || !presented) return false;
    const a = Buffer.from(presented);
    const b = Buffer.from(expected);
    return a.length === b.length && timingSafeEqual(a, b);
  }
}

/** `x-junction-deadline` (epoch ms) when the sender knows it, else the platform's request limit from now. */
function deadlineOf(header: string | undefined, requestDeadlineMs: number | null): Date | null {
  const at = Number(header);
  if (Number.isFinite(at) && at > 0) return new Date(at);
  return requestDeadlineMs ? new Date(Date.now() + requestDeadlineMs) : null;
}

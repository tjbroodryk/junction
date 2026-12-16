import { Body, Controller, Get, Headers, Param, Post, Res } from '@nestjs/common';
import type { SendMessageResult, VercelChatBody } from '@junction/shared/v1';
import type { Response } from 'express';
import { NotFound } from '../../kernel/index.js';
import type { TenantContext } from '../../tenancy/domain/caller.js';
import { CurrentTenant } from '../../tenancy/interface/current-caller.decorator.js';
import { RequireAccess } from '../../tenancy/interface/access.decorator.js';
import { RunService } from '../application/run.service.js';
import { VercelChat } from '../application/vercel-chat.js';
import { agentUiStream, owedByCaller, parseCursor, replayedUiStream } from './agent-ui-stream.js';
import { RunEventReader, type FollowResume } from './run-event.reader.js';
import { clientSignal, writeSse } from './sse.js';
import { sentToWire } from './wire.js';

/**
 * The Vercel AI SDK's way in. An agent run over UI messages, answered as a
 * UI message stream, so `useChat` can post here directly and the SDK's
 * agents can implement the AI SDK `Agent` interface on top. A translation
 * of `POST /v1/runs` and `/events`, which are junction's own.
 */
@Controller('vercel')
export class VercelController {
  constructor(
    private readonly chats: VercelChat,
    private readonly runs: RunService,
    private readonly tree: RunEventReader,
  ) {}

  /**
   * Runs the agent and streams it, every turn, until it finishes. The run
   * and conversation ids come back as `x-junction-run-id` and
   * `x-junction-conversation-id`. Tool calls stream as the model makes them
   * and outputs stream in as each is resolved. A client resolving what the
   * run waits on gets the same run's stream, under the same message id, so
   * it extends the message it has. See `VercelChat`.
   */
  @Post('chat')
  @RequireAccess('tenant')
  async chat(
    @CurrentTenant() tenant: TenantContext,
    @Body() body: VercelChatBody,
    @Res() res: Response,
    @Headers('last-event-id') lastEventId?: string,
  ): Promise<void> {
    const tenantId = tenant.tenantId.value;
    const signal = clientSignal(res);
    const turn = await this.chats.turn(tenantId, body, signal);
    const until = body.until ?? 'waiting';
    this.headers(res, turn.runId, turn.conversationId);
    switch (turn.kind) {
      case 'queued':
        res.status(202).json({ message: sentToWire(turn.sent.message), created: turn.sent.created, runId: turn.sent.runId } satisfies SendMessageResult);
        return;
      case 'replay':
        await this.replayed(res, tenantId, turn.runId, null, until, signal);
        return;
      case 'run':
        // A client that lost the stream re-posting with where it got to carries on from there.
        if (lastEventId) {
          await this.replayed(res, tenantId, turn.runId, lastEventId, until, signal);
          return;
        }
        await writeSse(res, agentUiStream(this.tree.follow(turn.runId, { signal }), turn.runId, { until }));
        return;
    }
  }

  /**
   * Where `useChat({ resume: true })` reconnects: `GET {api}/{chatId}/stream`.
   * 204 when there is nothing to resume, because no run of the chat is going
   * or the one that is waits on the caller (the stream that said so has
   * ended, and replaying it would run the caller's tools again). Otherwise
   * the run's message from its first turn, which the AI SDK puts in place of
   * the one it has; with a `Last-Event-ID`, only what comes after it.
   */
  @Get('chat/:chatId/stream')
  @RequireAccess('tenant')
  async reconnect(
    @CurrentTenant() tenant: TenantContext,
    @Param('chatId') chatId: string,
    @Res() res: Response,
    @Headers('last-event-id') lastEventId?: string,
  ): Promise<void> {
    const tenantId = tenant.tenantId.value;
    const active = await this.chats.activeRun(tenantId, chatId);
    if (!active) {
      res.status(204).end();
      return;
    }
    this.headers(res, active.run.id, active.conversationId);
    await this.replayed(res, tenantId, active.run.id, lastEventId ?? null, 'waiting', clientSignal(res), true);
  }

  private headers(res: Response, runId: string, conversationId: string): void {
    res.setHeader('x-junction-run-id', runId);
    res.setHeader('x-junction-conversation-id', conversationId);
    res.setHeader('access-control-expose-headers', 'x-junction-run-id, x-junction-conversation-id');
  }

  private async replayed(
    res: Response,
    tenantId: string,
    runId: string,
    lastEventId: string | null,
    until: 'waiting' | 'end',
    signal: AbortSignal,
    refuseOwed = false,
  ): Promise<void> {
    const cursor = parseCursor(lastEventId);
    const stored = await this.tree.replay(runId, cursor);
    if (!stored) throw new NotFound('run', runId);
    const run = await this.runs.get(tenantId, runId);
    if (refuseOwed && run.status === 'waiting' && stored.interrupts.some((interrupt) => interrupt.runId === runId && owedByCaller(interrupt))) {
      res.status(204).end();
      return;
    }
    const live = (resume: FollowResume) => this.tree.follow(runId, { signal, resume });
    await writeSse(res, replayedUiStream(runId, stored.turns, stored.interrupts, cursor, live, { until }));
  }
}

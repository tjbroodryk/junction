import { Body, Controller, Delete, Get, HttpCode, Param, Post, Put } from '@nestjs/common';
import type {
  AgentDefinition,
  ApprovalOverride,
  SetConversationApprovalsResult,
  CancelConversationBody,
  CancelConversationResult,
  CompactConversationBody,
  CompactConversationResult,
  Conversation as WireConversation,
  ConversationDetail,
  CreateConversationBody,
  SendMessageBody,
  SendMessageResult,
  UIMessage,
} from '@junction/shared/v1';
import { InvariantViolation } from '../../kernel/index.js';
import type { TenantContext } from '../../tenancy/domain/caller.js';
import { CurrentTenant } from '../../tenancy/interface/current-caller.decorator.js';
import { RequireAccess } from '../../tenancy/interface/access.decorator.js';
import { ApprovalOverrides } from '../application/approvals.js';
import { ConversationMessages } from '../application/conversation-messages.js';
import { Conversations } from '../application/conversations.js';
import { conversationDetailToWire, conversationToWire, sentToWire } from './wire.js';

/**
 * A conversation's record: its messages, what its run is waiting on, and
 * the maintenance on it. Turns are taken at `POST /v1/vercel/chat`, or as
 * agent runs on `POST /v1/runs` with a `conversationId`.
 */
@Controller('conversations')
export class ConversationsController {
  constructor(
    private readonly conversations: Conversations,
    private readonly sent: ConversationMessages,
    private readonly overrides: ApprovalOverrides,
  ) {}

  @Post()
  @HttpCode(201)
  @RequireAccess('tenant')
  async create(@CurrentTenant() tenant: TenantContext, @Body() body: CreateConversationBody): Promise<WireConversation> {
    return conversationToWire(
      await this.conversations.create(tenant.tenantId.value, {
        externalId: body?.externalId ?? null,
        system: body?.system ?? null,
        defaultModelId: body?.defaultModelId ?? null,
        metadata: body?.metadata ?? {},
        messages: body?.messages ?? [],
      }),
    );
  }

  @Get(':id')
  @RequireAccess('tenant')
  async get(@CurrentTenant() tenant: TenantContext, @Param('id') id: string): Promise<ConversationDetail> {
    return conversationDetailToWire(await this.conversations.detail(tenant.tenantId.value, id));
  }

  /**
   * A message for the conversation, whatever its run is doing: queued
   * behind the run going (the default), steered into it, or sent in its
   * place. See `SendMode`. `202`: it is taken; `runId` says which run reads it.
   */
  @Post(':id/messages')
  @HttpCode(202)
  @RequireAccess('tenant')
  async send(@CurrentTenant() tenant: TenantContext, @Param('id') id: string, @Body() body: SendMessageBody): Promise<SendMessageResult> {
    if (!body || typeof body.message !== 'object' || body.message === null) throw new InvariantViolation('`message` is required: a user message.');
    const sent = await this.sent.send({
      tenantId: tenant.tenantId.value,
      conversationId: id,
      message: body.message,
      ...(body.mode !== undefined ? { mode: body.mode } : {}),
      ...(body.idempotencyKey !== undefined ? { key: body.idempotencyKey } : {}),
      ...(body.agent ? { definition: { ...body.agent, kind: 'agent' } as AgentDefinition } : {}),
      ...(body.plugins !== undefined ? { plugins: body.plugins } : {}),
    });
    return { message: sentToWire(sent.message), created: sent.created, runId: sent.runId };
  }

  /** Takes back a message still waiting. `409` once a run has taken it. */
  @Delete(':id/messages/:messageId')
  @HttpCode(204)
  @RequireAccess('tenant')
  async unsend(@CurrentTenant() tenant: TenantContext, @Param('id') id: string, @Param('messageId') messageId: string): Promise<void> {
    await this.conversations.unsend(tenant.tenantId.value, id, messageId);
  }

  @Get(':id/messages')
  @RequireAccess('tenant')
  async messages(@CurrentTenant() tenant: TenantContext, @Param('id') id: string): Promise<UIMessage[]> {
    return this.conversations.messages(tenant.tenantId.value, id);
  }

  @Post(':id/cancel')
  @RequireAccess('tenant')
  async cancel(@CurrentTenant() tenant: TenantContext, @Param('id') id: string, @Body() body: CancelConversationBody): Promise<CancelConversationResult> {
    const cancelled = await this.conversations.cancel(tenant.tenantId.value, id, { reason: body?.reason ?? 'cancelled', drop: body?.drop === true });
    return { conversationId: id, ...cancelled };
  }

  @Get(':id/approvals')
  @RequireAccess('tenant')
  async approvals(@CurrentTenant() tenant: TenantContext, @Param('id') id: string): Promise<{ conversationId: string; override: ApprovalOverride | null }> {
    return { conversationId: id, override: await this.overrides.forConversation(tenant.tenantId.value, id) };
  }

  /**
   * Which tools ask first in every run on the conversation, from now on:
   * kept for the messages after, and applied to the run on it now. A run's
   * own override still wins over it.
   */
  @Put(':id/approvals')
  @RequireAccess('tenant')
  async setApprovals(@CurrentTenant() tenant: TenantContext, @Param('id') id: string, @Body() body: ApprovalOverride): Promise<SetConversationApprovalsResult> {
    return this.overrides.setForConversation(tenant.tenantId.value, id, body ?? {});
  }

  @Delete(':id/approvals')
  @RequireAccess('tenant')
  async clearApprovals(@CurrentTenant() tenant: TenantContext, @Param('id') id: string): Promise<SetConversationApprovalsResult> {
    return this.overrides.setForConversation(tenant.tenantId.value, id, null);
  }

  /**
   * Compacts the conversation now, whatever its size: the way out of a run
   * that failed with `context_overflow`. A 422 when even the compacted
   * conversation is more than the model takes.
   */
  @Post(':id/compact')
  @RequireAccess('tenant')
  async compact(@CurrentTenant() tenant: TenantContext, @Param('id') id: string, @Body() body: CompactConversationBody): Promise<CompactConversationResult> {
    const compacted = await this.conversations.compact(tenant.tenantId.value, id, {
      ...(body?.model !== undefined ? { model: body.model } : {}),
      ...(body?.compaction ? { compaction: body.compaction } : {}),
    });
    return { conversationId: id, ...compacted };
  }
}

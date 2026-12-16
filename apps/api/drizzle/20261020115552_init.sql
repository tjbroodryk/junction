-- The database as it starts: every migration before 2026-10-20 squashed into
-- this one. Generated from the Drizzle schema, plus the few things it does not
-- say, at the end. A database migrated before the squash is not upgraded from
-- here: `applyMigrations` refuses it, and it is made again.
CREATE TABLE "tenant" (
	"id" text PRIMARY KEY NOT NULL,
	"key_mode" text,
	"managed" boolean DEFAULT false NOT NULL,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"disabled_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "provider_credential" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text,
	"name" text NOT NULL,
	"provider" text NOT NULL,
	"secret_vault" text,
	"secret_name" text,
	"secret_vault_id" text,
	"base_url" text,
	"azure_resource" text,
	"api_version" text,
	"headers" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"aws" jsonb,
	"verified_at" timestamp with time zone,
	"last_error" text,
	"rotated_at" timestamp with time zone,
	"disabled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "secret" (
	"key" text PRIMARY KEY NOT NULL,
	"cipher" text NOT NULL,
	"key_id" text NOT NULL,
	"wrapped_key" text,
	"payload" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "model_deployment" (
	"key" text PRIMARY KEY NOT NULL,
	"id" text NOT NULL,
	"tenant_id" text,
	"model" text NOT NULL,
	"provider" text NOT NULL,
	"external_model_id" text NOT NULL,
	"credential" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "rate_limit_bucket" (
	"resource_key" text PRIMARY KEY NOT NULL,
	"tat" numeric(24, 6),
	"in_use" numeric(24, 6) DEFAULT '0' NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "rate_limit_pace" (
	"resource_key" text PRIMARY KEY NOT NULL,
	"tat" numeric(24, 6)
);
--> statement-breakpoint
CREATE TABLE "rate_limit_policy" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text,
	"pattern" text NOT NULL,
	"owner" text GENERATED ALWAYS AS (split_part(pattern, '::', 1)) STORED,
	"match_like" text GENERATED ALWAYS AS (replace(replace(replace(replace(pattern, '\', '\\'), '%', '\%'), '_', '\_'), '*', '%')) STORED,
	"specificity" integer GENERATED ALWAYS AS (length(replace(pattern, '*', ''))) STORED,
	"capacity" numeric(24, 6) NOT NULL,
	"refill_amount" numeric(24, 6) NOT NULL,
	"refill_period_ms" integer NOT NULL,
	"returns_on_release" boolean DEFAULT false NOT NULL,
	"horizon_ms" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "rate_limit_policy_owned" CHECK (position('::' IN "rate_limit_policy"."pattern") > 0 AND position('*' IN split_part("rate_limit_policy"."pattern", '::', 1)) = 0 AND ((split_part("rate_limit_policy"."pattern", '::', 1) IN ('platform', 'defaults') AND "rate_limit_policy"."tenant_id" IS NULL) OR split_part("rate_limit_policy"."pattern", '::', 1) = "rate_limit_policy"."tenant_id"))
);
--> statement-breakpoint
CREATE TABLE "rate_limit_reservation" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"taken" jsonb NOT NULL,
	"used" jsonb,
	"charged" jsonb,
	"surface" text NOT NULL,
	"taken_at" timestamp with time zone DEFAULT now() NOT NULL,
	"not_before" timestamp with time zone,
	"settled_at" timestamp with time zone,
	"lease_until" timestamp with time zone NOT NULL,
	"lease_lapsed" boolean DEFAULT false NOT NULL,
	"paced_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "conversation" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"external_id" text,
	"default_model_id" text,
	"system" text,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"next_position" integer DEFAULT 1 NOT NULL,
	"compaction_marker_id" text,
	"approvals" jsonb,
	"plugins" jsonb,
	"inbox_seq" integer DEFAULT 0 NOT NULL,
	"inbox_pending" integer DEFAULT 0 NOT NULL,
	"version" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "conversation_identity" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"external_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "message" (
	"id" text NOT NULL,
	"conversation_id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"role" text NOT NULL,
	"payload" jsonb NOT NULL,
	"position" integer NOT NULL,
	"status" text DEFAULT 'ready' NOT NULL,
	"revision" integer DEFAULT 0 NOT NULL,
	"attempt_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "message_conversation_id_id_pk" PRIMARY KEY("conversation_id","id")
);
--> statement-breakpoint
CREATE TABLE "tool_call" (
	"id" text PRIMARY KEY NOT NULL,
	"conversation_id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"tool_call_id" text NOT NULL,
	"run_id" text,
	"frame_id" text,
	"interrupt_id" text,
	"tool_name" text NOT NULL,
	"ordinal" integer NOT NULL,
	"input" jsonb NOT NULL,
	"status" text DEFAULT 'input_streaming' NOT NULL,
	"handout_state" text DEFAULT 'ready' NOT NULL,
	"output" jsonb,
	"error_text" text,
	"denial_reason" text,
	"ready_at" timestamp with time zone,
	"leased_at" timestamp with time zone,
	"dispatch_reservation_id" text,
	"deadline_at" timestamp with time zone,
	"completion_key" text,
	"resolved_by" text,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "usage_record" (
	"attempt_id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"model_id" text NOT NULL,
	"provider" text NOT NULL,
	"credential_source" text NOT NULL,
	"input_tokens" integer DEFAULT 0 NOT NULL,
	"output_tokens" integer DEFAULT 0 NOT NULL,
	"reasoning_tokens" integer DEFAULT 0 NOT NULL,
	"cache_read_input_tokens" integer DEFAULT 0 NOT NULL,
	"cache_write_input_tokens" integer DEFAULT 0 NOT NULL,
	"cost_micros" bigint DEFAULT 0 NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "usage_rollup" (
	"tenant_id" text NOT NULL,
	"day" date NOT NULL,
	"model_id" text NOT NULL,
	"provider" text NOT NULL,
	"credential_source" text NOT NULL,
	"calls" bigint DEFAULT 0 NOT NULL,
	"input_tokens" bigint DEFAULT 0 NOT NULL,
	"output_tokens" bigint DEFAULT 0 NOT NULL,
	"reasoning_tokens" bigint DEFAULT 0 NOT NULL,
	"cache_read_input_tokens" bigint DEFAULT 0 NOT NULL,
	"cache_write_input_tokens" bigint DEFAULT 0 NOT NULL,
	"cost_micros" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "usage_rollup_tenant_id_day_model_id_provider_credential_source_pk" PRIMARY KEY("tenant_id","day","model_id","provider","credential_source")
);
--> statement-breakpoint
CREATE TABLE "usage_rollup_progress" (
	"id" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"rolled_through" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "deployment_config" (
	"id" text PRIMARY KEY DEFAULT 'current' NOT NULL,
	"hash" text NOT NULL,
	"applied_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "collection" (
	"tenant_id" text NOT NULL,
	"name" text NOT NULL,
	"definition" jsonb NOT NULL,
	"next_flush_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "collection_tenant_id_name_pk" PRIMARY KEY("tenant_id","name")
);
--> statement-breakpoint
CREATE TABLE "collection_item" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"collection" text NOT NULL,
	"item" jsonb NOT NULL,
	"run_id" text NOT NULL,
	"node_path" text NOT NULL,
	"flush_id" text,
	"flushed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "compaction_policy" (
	"tenant_id" text NOT NULL,
	"name" text NOT NULL,
	"policy" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "compaction_policy_tenant_id_name_pk" PRIMARY KEY("tenant_id","name")
);
--> statement-breakpoint
CREATE TABLE "conversation_inbox" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"conversation_id" text NOT NULL,
	"seq" integer NOT NULL,
	"mode" text NOT NULL,
	"key" text NOT NULL,
	"message" jsonb NOT NULL,
	"from_run_id" text,
	"delivered_at" timestamp with time zone,
	"delivered_frame_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "frame" (
	"id" text NOT NULL,
	"run_id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"seq" integer NOT NULL,
	"key" text NOT NULL,
	"kind" text NOT NULL,
	"status" text DEFAULT 'running' NOT NULL,
	"attempt" integer DEFAULT 1 NOT NULL,
	"input" jsonb,
	"output" jsonb,
	"error" jsonb,
	"checkpoint" jsonb,
	"next_attempt_at" timestamp with time zone,
	"lease_until" timestamp with time zone,
	"leased_by" text,
	"event_seq" integer DEFAULT 0 NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone,
	CONSTRAINT "frame_pkey" PRIMARY KEY("run_id","id")
);
--> statement-breakpoint
CREATE TABLE "frame_event" (
	"run_id" text NOT NULL,
	"frame_id" text NOT NULL,
	"seq" integer NOT NULL,
	"type" text NOT NULL,
	"payload" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "frame_event_pkey" PRIMARY KEY("run_id","frame_id","seq")
);
--> statement-breakpoint
CREATE TABLE "interrupt" (
	"id" text NOT NULL,
	"run_id" text NOT NULL,
	"root_run_id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"frame_id" text,
	"kind" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"key" text NOT NULL,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"reservation_id" text,
	"held_claims" jsonb,
	"sole_holder" boolean DEFAULT false NOT NULL,
	"settled_holds" jsonb,
	"resolution" jsonb,
	"resolved_by" text,
	"resolved_handout" integer,
	"due_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone,
	"handout_state" text,
	"handout_queue" text,
	"handout_priority" smallint DEFAULT 0 NOT NULL,
	"handout_ready_at" timestamp with time zone,
	"handout_not_before" timestamp with time zone,
	"handout_lease_until" timestamp with time zone,
	"handouts" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "interrupt_pkey" PRIMARY KEY("run_id","id")
);
--> statement-breakpoint
CREATE TABLE "llm_cache" (
	"tenant_id" text NOT NULL,
	"cache_key" text NOT NULL,
	"turn" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "llm_cache_tenant_id_cache_key_pk" PRIMARY KEY("tenant_id","cache_key")
);
--> statement-breakpoint
CREATE TABLE "pod" (
	"id" text PRIMARY KEY NOT NULL,
	"liveness" text NOT NULL,
	"meta" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"registered_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "resource_queue" (
	"resource_key" text PRIMARY KEY NOT NULL,
	"virtual_time" double precision DEFAULT 0 NOT NULL,
	"next_drain_at" timestamp with time zone,
	"leased_by" text,
	"lease_until" timestamp with time zone,
	"drain_requested" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "resource_share" (
	"resource_key" text NOT NULL,
	"tenant_id" text NOT NULL,
	"finish_tag" double precision DEFAULT 0 NOT NULL,
	"weight" double precision DEFAULT 1 NOT NULL,
	CONSTRAINT "resource_share_resource_key_tenant_id_pk" PRIMARY KEY("resource_key","tenant_id")
);
--> statement-breakpoint
CREATE TABLE "run" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"process_kind" text NOT NULL,
	"process_name" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"group_key" text,
	"idempotency_key" text,
	"idempotency_hash" text,
	"parent_run_id" text,
	"parent_interrupt_id" text,
	"root_run_id" text NOT NULL,
	"depth" integer DEFAULT 0 NOT NULL,
	"trigger" text DEFAULT 'api' NOT NULL,
	"priority" smallint DEFAULT 0 NOT NULL,
	"definition_hash" text NOT NULL,
	"input" jsonb,
	"output" jsonb,
	"error" jsonb,
	"conversation_id" text,
	"turns_completed" integer DEFAULT 0 NOT NULL,
	"cancel_requested_at" timestamp with time zone,
	"cancel_reason" text,
	"leased_by" text,
	"lease_until" timestamp with time zone,
	"wake_requested" boolean DEFAULT false NOT NULL,
	"next_wake_at" timestamp with time zone,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"tool_queue" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"first_granted_at" timestamp with time zone,
	"frame_seq" integer DEFAULT 0 NOT NULL,
	"approvals" jsonb,
	"inbox_seq" integer DEFAULT 0 NOT NULL,
	"queued_seq" integer DEFAULT 0 NOT NULL,
	"follow_up_run_id" text
);
--> statement-breakpoint
CREATE TABLE "run_definition" (
	"hash" text PRIMARY KEY NOT NULL,
	"definition" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "run_group" (
	"tenant_id" text NOT NULL,
	"group_key" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"touched_at" timestamp with time zone DEFAULT now() NOT NULL,
	"closed_at" timestamp with time zone,
	"settled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "run_group_tenant_id_group_key_pk" PRIMARY KEY("tenant_id","group_key")
);
--> statement-breakpoint
CREATE TABLE "run_idempotency" (
	"tenant_id" text NOT NULL,
	"key" text NOT NULL,
	"run_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "run_idempotency_tenant_id_key_pk" PRIMARY KEY("tenant_id","key")
);
--> statement-breakpoint
CREATE TABLE "run_pause" (
	"tenant_id" text NOT NULL,
	"group_key" text,
	"reason" text,
	"paused_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "run_pause_target" UNIQUE NULLS NOT DISTINCT("tenant_id","group_key")
);
--> statement-breakpoint
-- UNLOGGED: losing it in a crash costs readers one fallback poll until their
-- next heartbeat, and it is written every few seconds per pod, so it should
-- not be in the WAL.
CREATE UNLOGGED TABLE "run_watcher" (
	"run_id" text NOT NULL,
	"pod_id" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "run_watcher_run_id_pod_id_pk" PRIMARY KEY("run_id","pod_id")
);
--> statement-breakpoint
CREATE TABLE "scheduled_wake" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"target" text NOT NULL,
	"due_at" timestamp with time zone NOT NULL,
	"dedupe_key" text,
	"lease_until" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "stream_log" (
	"attempt_id" text PRIMARY KEY NOT NULL,
	"run_id" text,
	"chunks" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"last_seq" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sweep_lease" (
	"name" text PRIMARY KEY NOT NULL,
	"leased_by" text NOT NULL,
	"lease_until" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "wake_dedupe" (
	"key" text PRIMARY KEY NOT NULL,
	"due_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "workflow_dedupe" (
	"tenant_id" text NOT NULL,
	"workflow_name" text NOT NULL,
	"node_id" text NOT NULL,
	"key" text NOT NULL,
	"window" text NOT NULL,
	"run_id" text NOT NULL,
	"claimed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workflow_dedupe_tenant_id_workflow_name_node_id_key_window_pk" PRIMARY KEY("tenant_id","workflow_name","node_id","key","window")
);
--> statement-breakpoint
CREATE TABLE "event" (
	"seq" bigserial PRIMARY KEY NOT NULL,
	"id" text NOT NULL,
	"type" text NOT NULL,
	"tenant_id" text NOT NULL,
	"key" text,
	"payload" jsonb NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "event_id_key" UNIQUE("id")
);
--> statement-breakpoint
CREATE TABLE "event_delivery" (
	"subscription" text NOT NULL,
	"event_seq" bigint NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"available_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_error" text,
	CONSTRAINT "event_delivery_subscription_event_seq_pk" PRIMARY KEY("subscription","event_seq")
);
--> statement-breakpoint
CREATE TABLE "event_subscription" (
	"name" text PRIMARY KEY NOT NULL,
	"topics" text[] NOT NULL,
	"pattern" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "model_health" (
	"key" text PRIMARY KEY NOT NULL,
	"failures" integer DEFAULT 0 NOT NULL,
	"window_started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"open_until" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "provider_credential" ADD CONSTRAINT "provider_credential_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "model_deployment" ADD CONSTRAINT "model_deployment_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rate_limit_policy" ADD CONSTRAINT "rate_limit_policy_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rate_limit_reservation" ADD CONSTRAINT "rate_limit_reservation_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversation" ADD CONSTRAINT "conversation_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversation_identity" ADD CONSTRAINT "conversation_identity_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "message" ADD CONSTRAINT "message_conversation_id_conversation_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversation"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "message" ADD CONSTRAINT "message_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tool_call" ADD CONSTRAINT "tool_call_conversation_id_conversation_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversation"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tool_call" ADD CONSTRAINT "tool_call_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_record" ADD CONSTRAINT "usage_record_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_rollup" ADD CONSTRAINT "usage_rollup_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "collection" ADD CONSTRAINT "collection_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "compaction_policy" ADD CONSTRAINT "compaction_policy_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversation_inbox" ADD CONSTRAINT "conversation_inbox_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversation_inbox" ADD CONSTRAINT "conversation_inbox_conversation_id_conversation_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversation"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "frame" ADD CONSTRAINT "frame_run_id_run_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."run"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "frame" ADD CONSTRAINT "frame_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "frame_event" ADD CONSTRAINT "frame_event_frame_fk" FOREIGN KEY ("run_id","frame_id") REFERENCES "public"."frame"("run_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "interrupt" ADD CONSTRAINT "interrupt_run_id_run_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."run"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "interrupt" ADD CONSTRAINT "interrupt_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "llm_cache" ADD CONSTRAINT "llm_cache_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "resource_share" ADD CONSTRAINT "resource_share_resource_key_resource_queue_resource_key_fk" FOREIGN KEY ("resource_key") REFERENCES "public"."resource_queue"("resource_key") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run" ADD CONSTRAINT "run_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_group" ADD CONSTRAINT "run_group_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_idempotency" ADD CONSTRAINT "run_idempotency_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_pause" ADD CONSTRAINT "run_pause_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_dedupe" ADD CONSTRAINT "workflow_dedupe_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "event_delivery" ADD CONSTRAINT "event_delivery_subscription_event_subscription_name_fk" FOREIGN KEY ("subscription") REFERENCES "public"."event_subscription"("name") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "event_delivery" ADD CONSTRAINT "event_delivery_event_seq_event_seq_fk" FOREIGN KEY ("event_seq") REFERENCES "public"."event"("seq") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "provider_credential_tenant_name" ON "provider_credential" USING btree ("tenant_id","name") WHERE "provider_credential"."tenant_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "provider_credential_platform_name" ON "provider_credential" USING btree ("name") WHERE "provider_credential"."tenant_id" IS NULL;--> statement-breakpoint
CREATE INDEX "model_deployment_tenant" ON "model_deployment" USING btree ("tenant_id");--> statement-breakpoint
CREATE UNIQUE INDEX "rate_limit_policy_pattern" ON "rate_limit_policy" USING btree ("pattern");--> statement-breakpoint
CREATE INDEX "rate_limit_policy_owner" ON "rate_limit_policy" USING btree ("owner","specificity" DESC);--> statement-breakpoint
CREATE INDEX "rate_limit_policy_tenant" ON "rate_limit_policy" USING btree ("tenant_id") WHERE "rate_limit_policy"."tenant_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "rate_limit_reservation_open" ON "rate_limit_reservation" USING btree ("lease_until") WHERE "rate_limit_reservation"."settled_at" IS NULL;--> statement-breakpoint
CREATE INDEX "rate_limit_reservation_tenant" ON "rate_limit_reservation" USING btree ("tenant_id","taken_at");--> statement-breakpoint
CREATE INDEX "rate_limit_reservation_settled" ON "rate_limit_reservation" USING btree ("settled_at") WHERE "rate_limit_reservation"."settled_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "conversation_tenant_updated" ON "conversation" USING btree ("tenant_id","updated_at");--> statement-breakpoint
CREATE UNIQUE INDEX "conversation_identity_external" ON "conversation_identity" USING btree ("tenant_id","external_id") WHERE "conversation_identity"."external_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "message_conversation_position" ON "message" USING btree ("conversation_id","position");--> statement-breakpoint
CREATE INDEX "message_conversation_live" ON "message" USING btree ("conversation_id","position") WHERE "message"."status" <> 'abandoned';--> statement-breakpoint
CREATE UNIQUE INDEX "tool_call_conversation_call" ON "tool_call" USING btree ("conversation_id","tool_call_id");--> statement-breakpoint
CREATE INDEX "tool_call_outstanding" ON "tool_call" USING btree ("conversation_id") WHERE "tool_call"."status" IN ('input_streaming','input_available');--> statement-breakpoint
CREATE INDEX "tool_call_audit" ON "tool_call" USING btree ("tenant_id","tool_name","requested_at");--> statement-breakpoint
CREATE INDEX "tool_call_frame" ON "tool_call" USING btree ("frame_id","ordinal");--> statement-breakpoint
CREATE INDEX "tool_call_run" ON "tool_call" USING btree ("run_id") WHERE "tool_call"."run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "usage_record_tenant_recorded" ON "usage_record" USING btree ("tenant_id","recorded_at");--> statement-breakpoint
CREATE INDEX "collection_due" ON "collection" USING btree ("next_flush_at") WHERE "next_flush_at" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "collection_item_once" ON "collection_item" USING btree ("tenant_id","collection","run_id","node_path");--> statement-breakpoint
CREATE INDEX "collection_item_pending" ON "collection_item" USING btree ("tenant_id","collection","id") WHERE "collection_item"."flush_id" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "conversation_inbox_key" ON "conversation_inbox" USING btree ("conversation_id","key");--> statement-breakpoint
CREATE INDEX "conversation_inbox_pending" ON "conversation_inbox" USING btree ("conversation_id","seq") WHERE "conversation_inbox"."delivered_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "frame_run_key" ON "frame" USING btree ("run_id","key");--> statement-breakpoint
CREATE INDEX "frame_running_leased_by" ON "frame" USING btree ("leased_by") WHERE "frame"."status" = 'running';--> statement-breakpoint
CREATE UNIQUE INDEX "frame_run_seq" ON "frame" USING btree ("run_id","seq");--> statement-breakpoint
CREATE INDEX "frame_running_lease" ON "frame" USING btree ("lease_until") WHERE "frame"."status" = 'running';--> statement-breakpoint
CREATE INDEX "frame_admit_reservation" ON "frame" USING btree (("output" ->> 'id')) WHERE "frame"."key" = 'run:admit';--> statement-breakpoint
CREATE UNIQUE INDEX "interrupt_run_key" ON "interrupt" USING btree ("run_id","key");--> statement-breakpoint
CREATE INDEX "interrupt_root_open" ON "interrupt" USING btree ("root_run_id") WHERE "interrupt"."status" = 'open';--> statement-breakpoint
CREATE INDEX "interrupt_due" ON "interrupt" USING btree ("due_at") WHERE "interrupt"."status" = 'open' AND "interrupt"."due_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "interrupt_open_reservation" ON "interrupt" USING btree ("reservation_id") WHERE "interrupt"."status" = 'open' AND "interrupt"."reservation_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "interrupt_handout_ready" ON "interrupt" USING btree ("handout_queue","handout_priority" DESC NULLS LAST,"handout_ready_at") WHERE "interrupt"."status" = 'open' AND "interrupt"."handout_state" = 'ready';--> statement-breakpoint
CREATE INDEX "interrupt_handout_leased" ON "interrupt" USING btree ("handout_queue") WHERE "interrupt"."status" = 'open' AND "interrupt"."handout_state" = 'leased';--> statement-breakpoint
CREATE INDEX "interrupt_event" ON "interrupt" USING btree ("tenant_id",("payload" ->> 'event')) WHERE "interrupt"."status" = 'open' AND "interrupt"."kind" = 'event';--> statement-breakpoint
CREATE INDEX "interrupt_group" ON "interrupt" USING btree ("tenant_id",("payload" ->> 'groupKey')) WHERE "interrupt"."status" = 'open' AND "interrupt"."kind" = 'run_group';--> statement-breakpoint
CREATE INDEX "interrupt_resource_waiting_tenant" ON "interrupt" USING btree (("payload" ->> 'resourceKey'),"tenant_id","created_at") WHERE "interrupt"."kind" = 'resource' AND "interrupt"."status" = 'open';--> statement-breakpoint
CREATE INDEX "llm_cache_expiry" ON "llm_cache" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "resource_queue_due" ON "resource_queue" USING btree ("next_drain_at") WHERE "resource_queue"."next_drain_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "run_tenant_key_status" ON "run" USING btree ("tenant_id","group_key","status","created_at") WHERE "run"."group_key" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "run_parent" ON "run" USING btree ("parent_run_id") WHERE "run"."parent_run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "run_active_wake" ON "run" USING btree ("next_wake_at") WHERE "run"."status" IN ('queued','running','waiting');--> statement-breakpoint
CREATE INDEX "run_conversation" ON "run" USING btree ("conversation_id") WHERE "run"."conversation_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "run_tenant_created" ON "run" USING btree ("tenant_id","created_at");--> statement-breakpoint
CREATE INDEX "run_tenant_process_created" ON "run" USING btree ("tenant_id","process_name","created_at");--> statement-breakpoint
CREATE INDEX "run_leased_by" ON "run" USING btree ("leased_by") WHERE "run"."leased_by" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "run_watcher_expires" ON "run_watcher" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "scheduled_wake_dedupe" ON "scheduled_wake" USING btree ("dedupe_key") WHERE "scheduled_wake"."dedupe_key" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "scheduled_wake_due" ON "scheduled_wake" USING btree ("due_at");--> statement-breakpoint
CREATE INDEX "scheduled_wake_target" ON "scheduled_wake" USING btree ("kind","target");--> statement-breakpoint
CREATE INDEX "stream_log_updated" ON "stream_log" USING btree ("updated_at");--> statement-breakpoint
CREATE INDEX "wake_dedupe_due" ON "wake_dedupe" USING btree ("due_at");--> statement-breakpoint
CREATE INDEX "event_created" ON "event" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "event_delivery_due" ON "event_delivery" USING btree ("subscription","available_at") WHERE status = 'pending';--> statement-breakpoint
CREATE INDEX "event_delivery_event" ON "event_delivery" USING btree ("event_seq");--> statement-breakpoint
CREATE INDEX "event_delivery_dead" ON "event_delivery" USING btree ("available_at") WHERE status = 'dead';--> statement-breakpoint
-- What the Drizzle schema does not say, by hand.
--
-- A child run goes with its parent, and a collection's items with it.
ALTER TABLE "run" ADD CONSTRAINT "run_parent_run_id_fkey" FOREIGN KEY ("parent_run_id") REFERENCES "run"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "collection_item" ADD CONSTRAINT "collection_item_tenant_id_collection_fkey" FOREIGN KEY ("tenant_id","collection") REFERENCES "collection"("tenant_id","name") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "deployment_config" ADD CONSTRAINT "deployment_config_id_check" CHECK ("id" = 'current');--> statement-breakpoint
ALTER TABLE "resource_share" ADD CONSTRAINT "resource_share_weight_check" CHECK ("weight" > 0);--> statement-breakpoint
ALTER TABLE "secret" ADD CONSTRAINT "secret_cipher_check" CHECK ("cipher" IN ('local', 'kms'));--> statement-breakpoint
-- Keys for the Postgres pod liveness's advisory locks. Cycling is safe: a key
-- is reused only after two billion registrations, long after its pod is gone.
CREATE SEQUENCE "pod_lock_key" AS integer CYCLE;--> statement-breakpoint
INSERT INTO "usage_rollup_progress" ("id", "rolled_through") VALUES (true, 'epoch');--> statement-breakpoint
-- `interrupt` and `frame` are updated once per call and per step: vacuumed
-- sooner and unslowed. A load test found interrupt's vacuum 24s into a pass
-- and still in its cost delay while the table grew, and vacuum falling behind
-- at the default scale factor.
ALTER TABLE "interrupt" SET (autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_cost_delay = 0);--> statement-breakpoint
ALTER TABLE "frame" SET (autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_cost_delay = 0);
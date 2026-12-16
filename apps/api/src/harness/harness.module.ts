import {
  type DynamicModule,
  Inject,
  Injectable,
  Logger,
  type MiddlewareConsumer,
  Module,
  type NestMiddleware,
  type NestModule,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
  type Provider,
} from '@nestjs/common';
import { LambdaClient } from '@aws-sdk/client-lambda';
import { beforeResponseEnd } from '@junction/observability/nest';
import type { NextFunction, Request, Response } from 'express';
import { CLOCK, type Clock } from '../kernel/index.js';
import {
  WAKE_DISPATCH_OPTIONS,
  WAKE_SENDER,
  WAKE_STORE,
  WakeDispatcher,
  type WakeSender,
  type WakeStore,
} from './application/wake-dispatcher.js';
import { PolledWakeStore } from './infrastructure/postgres/polled-wake-store.js';
import { PostgresWakeStore } from './infrastructure/postgres/postgres-wake-store.js';
import { CloudTasksWakeSender } from './infrastructure/push/cloud-tasks-wake-sender.js';
import { HttpWakeSender } from './infrastructure/push/http-wake-sender.js';
import { LambdaWakeSender } from './infrastructure/push/lambda-wake-sender.js';
import { PushScheduler } from './infrastructure/push/push-scheduler.js';
import { INTERNAL_OPTIONS, PushedWork, type InternalOptions } from './application/pushed-work.js';
import { InternalController } from './interface/internal.controller.js';
import { ConversationRepository } from '../conversations/infrastructure/postgres/conversation.repository.js';
import { CredentialResolver } from '../credentials/application/credential-resolver.js';
import { CREDENTIAL_LOOKUP } from '../credentials/application/credential-lookup.js';
import { MODEL_DEPLOYMENT_STORE } from '../models/application/model-deployment-store.js';
import { ModelDeployments } from '../models/application/model-deployments.js';
import { PostgresModelDeploymentStore } from '../models/infrastructure/postgres/postgres-model-deployment-store.js';
import { DispatchExecutor } from './application/executors/dispatch.executor.js';
import { ToolRetryExecutor } from './application/executors/tool-retry.executor.js';
import { ToolApprovedExecutor } from './application/executors/tool-approved.executor.js';
import { CompactExecutor } from './application/executors/compact.executor.js';
import { COMPACTION_POLICY_STORE, CompactionService } from './application/compaction.js';
import { PostgresCompactionPolicyStore } from './infrastructure/postgres/postgres-compaction-policy-store.js';
import { PostgresLlmCache } from './infrastructure/postgres/postgres-llm-cache.js';
import { CompactionPoliciesController } from './interface/compaction-policies.controller.js';
import { RunEventReader } from './interface/run-event.reader.js';
import { VercelController } from './interface/vercel.controller.js';
import { ExtractExecutor, LlmExecutor } from './application/executors/llm.executor.js';
import { WORKFLOW_NODE_EXECUTORS } from './application/executors/workflow-node.executors.js';
import { DEFAULT_HARNESS_TIMING, EXECUTORS, HARNESS_TIMING, Harness, ORCHESTRATORS, type HarnessTiming } from './application/harness.js';
import { CHILD_RUN_STARTER, InterruptService, TOOL_CALL_LEDGER } from './application/interrupt.service.js';
import { MODEL_CATALOG } from './application/model-catalog.js';
import {
  CONTINUATION_SCHEDULER,
  CONVERSATION_INBOX,
  HARNESS_STORE,
  MODEL_CALLER,
  RESOURCE_GATE,
  RESOURCE_QUEUE_STORE,
  LLM_CACHE,
  TRANSCRIPT_STORE,
  WAKE_DEDUPE,
  RUN_PAUSE_STORE,
  RUN_WATCHER_REGISTRY,
  SCHEDULER_ADAPTER,
  type ContinuationScheduler,
  type RunPauseStore,
  type WakeDedupe,
} from './application/ports.js';
import { AfterCommitScheduler } from './application/after-commit-scheduler.js';
import { DEFAULT_IN_PROCESS_WAIT_MS, IN_PROCESS_WAIT_MS, ResourceAdmission } from './application/resource-admission.js';
import { DRAIN_ORDER, ResourceDrain } from './application/resource-drain.js';
import { ResourceLedger } from './application/resource-ledger.js';
import { PostgresResourceQueueStore } from './infrastructure/postgres/postgres-resource-queue-store.js';
import { PostgresRunPauseStore } from './infrastructure/postgres/postgres-run-pause-store.js';
import { RedisResourceQueueStore } from './infrastructure/redis/redis-resource-queue-store.js';
import { RedisRunPauseStore } from './infrastructure/redis/redis-run-pause-store.js';
import { UNIT_OF_WORK, type UnitOfWork } from '../database/unit-of-work.js';
import { LIMITS_BACKEND, type LimitsBackend } from '../limits/limits.module.js';
import { executors, orchestrators } from './application/registry.js';
import { RunControls } from './application/run-controls.js';
import { ApprovalOverrides } from './application/approvals.js';
import { RunService } from './application/run.service.js';
import { RunSignals } from './application/run-signals.js';
import { AttemptChunks } from './application/attempt-chunks.js';
import { ToolInvoker } from './application/tool-invoker.js';
import { DEFAULT_STREAM_LOG_RETENTION_MS, STREAM_LOG, STREAM_LOG_RETENTION_MS } from './application/stream-log.js';
import { RunChunkReader } from './application/run-chunk.reader.js';
import { Sweeper } from './application/sweeper.js';
import { AiSdkModelCaller } from './infrastructure/ai-sdk/ai-sdk-model-caller.js';
import { CallerModelCaller } from './application/caller-model-caller.js';
import { ModelCalls } from './application/model-calls.js';
import { RoutedModelCaller } from './application/routed-model-caller.js';
import { ModelCallsController } from './interface/model-calls.controller.js';
import { RateLimiterGate } from './infrastructure/limits/rate-limiter-gate.js';
import { LocalScheduler } from './infrastructure/memory/local-scheduler.js';
import { RabbitMqScheduler } from './infrastructure/rabbitmq/rabbitmq-scheduler.js';
import { type HeartbeatLivenessOptions, PostgresHeartbeatLiveness } from './infrastructure/postgres/postgres-heartbeat-liveness.js';
import { PostgresPodLiveness } from './infrastructure/postgres/postgres-pod-liveness.js';
import { RabbitMqPodLiveness } from './infrastructure/rabbitmq/rabbitmq-pod-liveness.js';
import { RedisPodLiveness } from './infrastructure/redis/redis-pod-liveness.js';
import { RedisScheduler } from './infrastructure/redis/redis-scheduler.js';
import { RedisToolSender } from './infrastructure/redis/redis-tool-sender.js';
import { PostgresPodRegistry } from './infrastructure/postgres/postgres-pod-registry.js';
import { PostgresWakeDedupe } from './infrastructure/postgres/postgres-wake-dedupe.js';
import { PostgresRunWatcherRegistry } from './infrastructure/postgres/postgres-run-watcher-registry.js';
import {
  NoopPodLiveness,
  Reaper,
  POD_LIFECYCLE_OPTIONS,
  POD_LIVENESS,
  POD_REGISTRY,
  PodLifecycle,
  type PodLifecycleOptions,
} from './application/liveness.js';
import { type Connection, type RedisSettings, chosen, rabbitFromEnv, redisFromEnv } from '../backend.js';
import { REDIS, type RedisClient } from '../redis.module.js';
import type { z } from 'zod';
import { type Env, needed, nonNegative, oneOf, onOff, optionalPositive, positive, readEnv, text } from '../env.js';
import { leasesFromEnv } from '../leases.js';
import { JUNCTION_CONFIG, type JunctionConfig } from '../config.js';
import { DATABASE, DATABASE_URL, type Database } from '../database/database.module.js';
import { RESOLVE_BATCHES, DEFAULT_RESOLVE_BATCHES, PostgresHarnessStore, type ResolveBatches } from './infrastructure/postgres/postgres-harness-store.js';
import { PostgresStreamLog } from './infrastructure/postgres/postgres-stream-log.js';
import { PostgresToolCallLedger } from './infrastructure/postgres/postgres-tool-call-ledger.js';
import { ModelDeploymentsCatalog } from './infrastructure/model-deployments-catalog.js';
import { PostgresTranscriptStore } from './infrastructure/postgres/postgres-transcript-store.js';
import { ConversationsController } from './interface/conversations.controller.js';
import { EventsController } from './interface/events.controller.js';
import { InterruptsController } from './interface/interrupts.controller.js';
import { ToolCallsController } from './interface/tool-calls.controller.js';
import { PullToolSignal, ToolLeasePolls } from './application/pull-tool-signal.js';
import { ToolLeases } from './application/tool-leases.js';
import { TOOL_HAND_OUT_OPTIONS, TOOL_HAND_OUT_STORE, TOOL_SENDER, ToolHandOuts, type ToolSender } from './application/tool-hand-outs.js';
import { PostgresToolHandOutStore } from './infrastructure/postgres/postgres-tool-hand-out-store.js';
import { RabbitMqToolSender } from './infrastructure/rabbitmq/rabbitmq-tool-sender.js';
import { LambdaToolSender } from './infrastructure/push/lambda-tool-sender.js';
import { EVENT_PUBLISHER, type EventPublisher } from '../event-bus/application/event-bus.js';
import { RunGroupsController } from './interface/run-groups.controller.js';
import { RunsController } from './interface/runs.controller.js';
import { WorkflowsController } from './interface/workflows.controller.js';
import { DEDUPE_STORE } from './application/dedupe.js';
import { PostgresDedupeStore } from './infrastructure/postgres/postgres-dedupe-store.js';
import { COLLECTION_STORE, CollectionService } from './application/collections.js';
import { PostgresCollectionStore } from './infrastructure/postgres/postgres-collection-store.js';
import { CollectionsController } from './interface/collections.controller.js';
import { USAGE_LEDGER } from './application/usage.js';
import { RouteExecutor } from './application/executors/route.executor.js';
import { DeliverExecutor } from './application/executors/deliver.executor.js';
import { ConversationMessages } from './application/conversation-messages.js';
import { Conversations } from './application/conversations.js';
import { VercelChat } from './application/vercel-chat.js';
import { PostgresConversationInbox } from './infrastructure/postgres/postgres-conversation-inbox.js';
import { TurnContexts } from './application/turn-contexts.js';
import { MODEL_HEALTH } from '../plugins/application/model-health.js';
import { PostgresModelHealth } from '../plugins/infrastructure/postgres/postgres-model-health.js';
import { PostgresUsageLedger } from '../usage/infrastructure/postgres/postgres-usage-ledger.js';
import { UsageReports } from '../usage/application/usage-reports.js';
import { UsageController } from '../usage/interface/usage.controller.js';
import { ModelsController } from '../models/interface/models.controller.js';

/** Who delivers wakes. */
export type SchedulerKind = 'local' | 'rabbitmq' | 'redis' | 'push';

/**
 * Where the push scheduler sends a wake (`JUNCTION_PUSH_TARGET`, read as the
 * sender needs it: a URL, a function name, a URL). See `WakeSender`.
 */
export type PushSenderConfig =
  | { kind: 'http'; url: string; delivery: 'queue' | 'direct' }
  | { kind: 'lambda'; advanceFunction: string; timerFunction: string | null }
  | { kind: 'cloud-tasks'; queue: string; targetUrl: string; serviceAccount: string | null };

export type SchedulerConfig =
  | {
      kind: 'local';
      /** Advances at once (`JUNCTION_SCHEDULER_CONCURRENCY`); more wait in memory rather than on the pool. */
      concurrency: number;
    }
  | ({ kind: 'rabbitmq'; concurrency?: number } & Connection)
  | ({ kind: 'redis'; concurrency: number } & RedisSettings)
  | {
      kind: 'push';
      sender: PushSenderConfig;
      /** This pod runs the always-on wake dispatcher: the `dispatcher` entrypoint was asked for. */
      runWakeDispatcher: boolean;
      /** Requests this pod serves send what has come due on their way out (`JUNCTION_DELIVER_ON_REQUESTS`). */
      deliverOnRequests: boolean;
      concurrency: number;
    };

/** How a pod proves it is alive. See `PodLiveness`. */
export type LivenessConfig =
  | { kind: 'postgres' }
  | ({ kind: 'rabbitmq' } & Connection)
  | ({ kind: 'redis' } & RedisSettings)
  | ({ kind: 'heartbeat' } & HeartbeatLivenessOptions)
  | { kind: 'lease' };

export interface HarnessRuntime {
  scheduler: SchedulerConfig;
  liveness: LivenessConfig;
  lifecycle: PodLifecycleOptions;
  timing: HarnessTiming;
  internal: InternalOptions;
  /** `JUNCTION_STREAM_RETENTION_MS`, default a day: how long a finished run's stream log is kept. */
  streamLogRetentionMs: number;
  toolTransport: ToolTransportConfig;
  /**
   * `JUNCTION_RESOLVE_BATCHES`, default 12: how many statements of
   * resolutions (workers' tool results and the rest) a pod has out at once, those arriving meanwhile going together
   * in the next. Too few and results queue behind them, and workers wait on them
   * holding their calls; as many as the pool's connections and they never batch.
   * `JUNCTION_RESOLVE_BATCH_MAX`, default 20: the most resolutions in one
   * statement. `JUNCTION_RESOLVE_BATCH_WAIT_MS`, default 5: how long a short
   * batch waits for more (0: never waits), and `JUNCTION_RESOLVE_BATCH_WAIT_FROM`,
   * default half of `JUNCTION_RESOLVE_BATCHES`: only while that many are out.
   * Advances' run releases go in batches of their own with the same settings.
   */
  resolveBatches: ResolveBatches;
}

/**
 * How queued tool calls reach workers (`JUNCTION_TOOL_TRANSPORT`): `pull`
 * (the default: workers lease over HTTP), `rabbitmq` (a message per call on
 * the queue's own AMQP queue; `RABBITMQ_URL`, `RABBITMQ_PREFIX`), `redis`
 * (an entry per call on the queue's own stream; `REDIS_URL`, `REDIS_PREFIX`)
 * or `lambda` (an async invoke of `JUNCTION_LAMBDA_TOOL_FUNCTION`, where
 * `{queue}` is the queue). A push adapter's worker has
 * `JUNCTION_TOOL_LEASE_MS` (five minutes, `leases.ts`) to resolve or renew
 * before the call goes out again.
 */
export type ToolTransportConfig = { leaseMs: number } & (
  | { transport: 'pull' }
  | ({ transport: 'rabbitmq' } & Connection)
  | ({ transport: 'redis' } & RedisSettings)
  | { transport: 'lambda'; functionName: string }
);

export const SCHEDULER_KIND = Symbol('SchedulerKind');
const PUSH_CONFIG = Symbol('PushConfig');

/**
 * `JUNCTION_SCHEDULER` (local | rabbitmq | redis | push),
 * `JUNCTION_LIVENESS` (postgres | rabbitmq | redis | heartbeat | lease, with
 * `JUNCTION_LIVENESS_TTL_MS` for heartbeat) and
 * `JUNCTION_TOOL_TRANSPORT` (pull | rabbitmq | redis | lambda), each defaulting
 * to what `JUNCTION_BACKEND` gives it (see `backend.ts`). As `rabbitmq` they
 * take `RABBITMQ_URL` and `RABBITMQ_PREFIX`, the event bus's; as `redis`,
 * `REDIS_PREFIX` and the process's one client (`REDIS`). An unknown value stops
 * the boot rather than quietly running as the default.
 */
export function harnessRuntimeFromEnv(env: Env = process.env): HarnessRuntime {
  const read = readEnv(shape, env);
  const leases = leasesFromEnv(env);
  const concurrency = (fallback: number) => read.JUNCTION_SCHEDULER_CONCURRENCY ?? fallback;

  const schedulerSetting = chosen(env, 'JUNCTION_SCHEDULER');
  let scheduler: SchedulerConfig;
  switch (schedulerSetting.value) {
    case 'local':
      // Higher than the queue schedulers' 16: an advance making a model call
      // holds its slot for the call, and a tool call parks rather than holding one.
      scheduler = { kind: 'local', concurrency: concurrency(64) };
      break;
    case 'rabbitmq':
      scheduler = { kind: 'rabbitmq', ...rabbitFromEnv(env, schedulerSetting.by), concurrency: concurrency(16) };
      break;
    case 'redis':
      scheduler = { kind: 'redis', ...redisFromEnv(env), concurrency: concurrency(16) };
      break;
    case 'push': {
      if (!read.JUNCTION_INTERNAL_TOKEN) throw new Error(`${schedulerSetting.by} needs JUNCTION_INTERNAL_TOKEN, which wakes are delivered with`);
      const sender = pushSender(env, read);
      scheduler = {
        kind: 'push',
        sender,
        // Set from the pod's entrypoints, in `AppModule.forRoot`.
        runWakeDispatcher: false,
        // Off where it would hold a request for the length of the work it sends.
        deliverOnRequests: read.JUNCTION_DELIVER_ON_REQUESTS && !(sender.kind === 'http' && sender.delivery === 'direct'),
        concurrency: concurrency(16),
      };
      break;
    }
    default:
      throw new Error(`JUNCTION_SCHEDULER must be local, rabbitmq, redis or push, not "${schedulerSetting.value}"`);
  }

  const livenessSetting = chosen(env, 'JUNCTION_LIVENESS');
  let liveness: LivenessConfig;
  switch (livenessSetting.value) {
    case 'postgres':
      liveness = { kind: 'postgres' };
      break;
    case 'rabbitmq':
      liveness = { kind: 'rabbitmq', ...rabbitFromEnv(env, livenessSetting.by) };
      break;
    case 'redis':
      liveness = { kind: 'redis', ...redisFromEnv(env) };
      break;
    case 'heartbeat':
      liveness = { kind: 'heartbeat', ttlMs: read.JUNCTION_LIVENESS_TTL_MS };
      break;
    case 'lease':
      liveness = { kind: 'lease' };
      break;
    default:
      throw new Error(`JUNCTION_LIVENESS must be postgres, rabbitmq, redis, heartbeat or lease, not "${livenessSetting.value}"`);
  }

  const leaseMs = leases.toolMs;
  const toolSetting = chosen(env, 'JUNCTION_TOOL_TRANSPORT');
  let toolTransport: ToolTransportConfig;
  switch (toolSetting.value) {
    case 'pull':
      toolTransport = { transport: 'pull', leaseMs };
      break;
    case 'rabbitmq':
      toolTransport = { transport: 'rabbitmq', ...rabbitFromEnv(env, toolSetting.by), leaseMs };
      break;
    case 'redis':
      toolTransport = { transport: 'redis', ...redisFromEnv(env), leaseMs };
      break;
    case 'lambda':
      toolTransport = { transport: 'lambda', functionName: needed(env, 'JUNCTION_LAMBDA_TOOL_FUNCTION', toolSetting.by), leaseMs };
      break;
    default:
      throw new Error(`JUNCTION_TOOL_TRANSPORT must be pull, rabbitmq, redis or lambda, not "${toolSetting.value}"`);
  }

  const timing: HarnessTiming = {
    runLeaseMs: leases.runMs,
    frameLeaseMs: leases.frameMs,
    advanceBudgetMs: read.JUNCTION_ADVANCE_BUDGET_MS,
  };
  const requestDeadlineMs = read.JUNCTION_REQUEST_DEADLINE_MS;
  // Shorter, and every advance would find no time for a step and hand the run straight back.
  if (requestDeadlineMs !== null && requestDeadlineMs <= timing.advanceBudgetMs) {
    throw new Error(`JUNCTION_REQUEST_DEADLINE_MS (${requestDeadlineMs}) must be longer than JUNCTION_ADVANCE_BUDGET_MS (${timing.advanceBudgetMs})`);
  }

  const batches = Math.floor(read.JUNCTION_RESOLVE_BATCHES);
  return {
    scheduler,
    liveness,
    lifecycle: {
      checkEveryMs: read.JUNCTION_LIVENESS_CHECK_MS,
      graceMs: read.JUNCTION_SHUTDOWN_GRACE_MS,
    },
    timing,
    internal: {
      token: read.JUNCTION_INTERNAL_TOKEN ?? null,
      requestDeadlineMs,
      holdWaitsMs: read.JUNCTION_HOLD_WAITS_MS,
    },
    streamLogRetentionMs: read.JUNCTION_STREAM_RETENTION_MS,
    toolTransport,
    resolveBatches: {
      concurrency: batches,
      maxBatch: Math.floor(read.JUNCTION_RESOLVE_BATCH_MAX),
      maxWaitMs: read.JUNCTION_RESOLVE_BATCH_WAIT_MS,
      waitFrom: Math.floor(read.JUNCTION_RESOLVE_BATCH_WAIT_FROM ?? Math.ceil(batches / 2)),
    },
  };
}

const shape = {
  JUNCTION_SCHEDULER_CONCURRENCY: optionalPositive(),
  JUNCTION_INTERNAL_TOKEN: text(),
  JUNCTION_DELIVER_ON_REQUESTS: onOff(true),
  JUNCTION_PUSH_SENDER: oneOf(['http', 'lambda', 'cloud-tasks'], 'http'),
  JUNCTION_PUSH_DELIVERY: oneOf(['queue', 'direct'], 'queue'),
  JUNCTION_LAMBDA_TIMER_FUNCTION: text(),
  JUNCTION_CLOUD_TASKS_SERVICE_ACCOUNT: text(),
  JUNCTION_ADVANCE_BUDGET_MS: positive(DEFAULT_HARNESS_TIMING.advanceBudgetMs),
  JUNCTION_REQUEST_DEADLINE_MS: optionalPositive(),
  JUNCTION_HOLD_WAITS_MS: nonNegative(0),
  JUNCTION_LIVENESS_CHECK_MS: positive(2_000),
  JUNCTION_LIVENESS_TTL_MS: positive(8_000),
  JUNCTION_SHUTDOWN_GRACE_MS: positive(20_000),
  JUNCTION_STREAM_RETENTION_MS: positive(DEFAULT_STREAM_LOG_RETENTION_MS),
  JUNCTION_RESOLVE_BATCHES: positive(DEFAULT_RESOLVE_BATCHES.concurrency),
  JUNCTION_RESOLVE_BATCH_MAX: positive(DEFAULT_RESOLVE_BATCHES.maxBatch),
  JUNCTION_RESOLVE_BATCH_WAIT_MS: nonNegative(DEFAULT_RESOLVE_BATCHES.maxWaitMs),
  JUNCTION_RESOLVE_BATCH_WAIT_FROM: optionalPositive(),
};

type Read = z.output<z.ZodObject<typeof shape>>;

/**
 * `JUNCTION_PUSH_SENDER` says how a wake is sent and what
 * `JUNCTION_PUSH_TARGET` is: `http` (a URL to POST to; `JUNCTION_PUSH_DELIVERY`
 * queue | direct), `lambda` (the advance function, and
 * `JUNCTION_LAMBDA_TIMER_FUNCTION` for delays) or `cloud-tasks` (the
 * `/v1/internal/wake` the tasks call, on `JUNCTION_CLOUD_TASKS_QUEUE` as
 * `JUNCTION_CLOUD_TASKS_SERVICE_ACCOUNT`).
 */
function pushSender(env: Env, read: Read): PushSenderConfig {
  const sender = read.JUNCTION_PUSH_SENDER;
  const by = `JUNCTION_SCHEDULER=push with JUNCTION_PUSH_SENDER=${sender}`;
  const target = needed(env, 'JUNCTION_PUSH_TARGET', by);
  switch (sender) {
    case 'http':
      return { kind: 'http', url: target, delivery: read.JUNCTION_PUSH_DELIVERY };
    case 'lambda':
      return { kind: 'lambda', advanceFunction: target, timerFunction: read.JUNCTION_LAMBDA_TIMER_FUNCTION ?? null };
    case 'cloud-tasks':
      return {
        kind: 'cloud-tasks',
        queue: needed(env, 'JUNCTION_CLOUD_TASKS_QUEUE', by),
        targetUrl: target,
        serviceAccount: read.JUNCTION_CLOUD_TASKS_SERVICE_ACCOUNT ?? null,
      };
  }
}

function senderFor(config: PushSenderConfig, token: string | null): WakeSender {
  switch (config.kind) {
    case 'http':
      return new HttpWakeSender({ url: config.url, delivery: config.delivery, token });
    case 'lambda':
      return new LambdaWakeSender(new LambdaClient({}), { advanceFunction: config.advanceFunction, timerFunction: config.timerFunction, token });
    case 'cloud-tasks':
      return new CloudTasksWakeSender({ queue: config.queue, targetUrl: config.targetUrl, serviceAccount: config.serviceAccount, token });
  }
}

/**
 * The harness, wired for a running service.
 *
 * Postgres behind every port, the AI SDK in front of the providers, and one
 * choice: who delivers wakes — a timer in this pod, RabbitMQ, Redis, or a
 * push sender. The in-memory adapters are not bound here on purpose; they are the
 * test suite's, and `test/harness/support.ts` wires them by hand so the
 * production graph and the test graph are visibly the same shape.
 */
@Module({})
export class HarnessModule implements NestModule, OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(HarnessModule.name);
  private sweepTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    @Inject(SCHEDULER_KIND) private readonly kind: SchedulerKind,
    @Inject(SCHEDULER_ADAPTER) private readonly scheduler: ContinuationScheduler,
    private readonly harness: Harness,
    private readonly sweeper: Sweeper,
    private readonly drains: ResourceDrain,
    private readonly dispatcher: WakeDispatcher,
    @Inject(PUSH_CONFIG) private readonly push: Extract<SchedulerConfig, { kind: 'push' }> | null,
    @Inject(TOOL_SENDER) private readonly toolSender: ToolSender,
  ) {}

  static forRoot(runtime: HarnessRuntime): DynamicModule {
    const { scheduler, liveness } = runtime;
    const adapterProvider: Provider =
      scheduler.kind === 'rabbitmq'
        ? { provide: SCHEDULER_ADAPTER, inject: [WAKE_DEDUPE], useFactory: (dedupe: WakeDedupe) => new RabbitMqScheduler(scheduler, dedupe) }
        : scheduler.kind === 'redis'
          ? { provide: SCHEDULER_ADAPTER, inject: [REDIS, WAKE_DEDUPE], useFactory: (redis: RedisClient, dedupe: WakeDedupe) => new RedisScheduler(redis, scheduler, dedupe) }
          : scheduler.kind === 'push'
            ? { provide: SCHEDULER_ADAPTER, inject: [WAKE_STORE, WAKE_SENDER], useFactory: (store: WakeStore, sender: WakeSender) => new PushScheduler(store, sender) }
            : { provide: SCHEDULER_ADAPTER, inject: [CLOCK], useFactory: (clock: Clock) => new LocalScheduler(clock, scheduler.concurrency) };
    const schedulerProviders: Provider[] = [
      adapterProvider,
      {
        provide: CONTINUATION_SCHEDULER,
        inject: [UNIT_OF_WORK, SCHEDULER_ADAPTER],
        useFactory: (uow: UnitOfWork, adapter: ContinuationScheduler) => new AfterCommitScheduler(uow, adapter),
      },
    ];

    // The outbox and the dispatcher are always there, so `junction sweep` and
    // `/internal/sweep` work whatever the scheduler; with no sender they do nothing.
    const pushProviders: Provider[] = [
      {
        provide: WAKE_STORE,
        inject: [DATABASE, DATABASE_URL, JUNCTION_CONFIG],
        // Through a transaction-mode pooler a LISTEN hears nothing (PgBouncer) or pins (RDS Proxy).
        useFactory: (db: Database, url: string, config: JunctionConfig) =>
          config.database.pooler === 'transaction' ? new PolledWakeStore(db, { minPollMs: 100, maxPollMs: 1_000 }) : new PostgresWakeStore(db, url),
      },
      { provide: WAKE_SENDER, useValue: scheduler.kind === 'push' ? senderFor(scheduler.sender, runtime.internal.token) : null },
      { provide: WAKE_DISPATCH_OPTIONS, useValue: { concurrency: scheduler.kind === 'push' ? scheduler.concurrency : 16 } },
      { provide: PUSH_CONFIG, useValue: scheduler.kind === 'push' ? scheduler : null },
      { provide: INTERNAL_OPTIONS, useValue: runtime.internal },
      WakeDispatcher,
    ];

    const livenessProvider: Provider =
      liveness.kind === 'postgres'
        ? { provide: POD_LIVENESS, inject: [DATABASE_URL, DATABASE], useFactory: (url: string, db: Database) => new PostgresPodLiveness(url, db) }
        : liveness.kind === 'rabbitmq'
          ? { provide: POD_LIVENESS, useFactory: () => new RabbitMqPodLiveness(liveness) }
          : liveness.kind === 'redis'
            ? { provide: POD_LIVENESS, inject: [REDIS], useFactory: (redis: RedisClient) => new RedisPodLiveness(redis, liveness) }
            : liveness.kind === 'heartbeat'
              ? { provide: POD_LIVENESS, inject: [DATABASE], useFactory: (db: Database) => new PostgresHeartbeatLiveness(db, liveness) }
              : { provide: POD_LIVENESS, useFactory: () => new NoopPodLiveness() };

    const { toolTransport } = runtime;
    const toolHandOutProviders: Provider[] = [
      { provide: TOOL_HAND_OUT_STORE, useClass: PostgresToolHandOutStore },
      { provide: TOOL_HAND_OUT_OPTIONS, useValue: { leaseMs: toolTransport.leaseMs } },
      toolTransport.transport === 'rabbitmq'
        ? { provide: TOOL_SENDER, useFactory: () => new RabbitMqToolSender(toolTransport) }
        : toolTransport.transport === 'redis'
          ? { provide: TOOL_SENDER, inject: [REDIS], useFactory: (redis: RedisClient) => new RedisToolSender(redis, toolTransport) }
          : toolTransport.transport === 'lambda'
            ? { provide: TOOL_SENDER, useFactory: () => new LambdaToolSender(new LambdaClient({}), toolTransport) }
            : { provide: TOOL_SENDER, inject: [EVENT_PUBLISHER], useFactory: (events: EventPublisher) => new PullToolSignal(events) },
      ToolHandOuts,
      ToolLeasePolls,
      ToolLeases,
    ];

    return {
      module: HarnessModule,
      providers: [
        { provide: SCHEDULER_KIND, useValue: scheduler.kind },
        ...schedulerProviders,
        ...pushProviders,
        ...toolHandOutProviders,
        livenessProvider,
        { provide: WAKE_DEDUPE, useClass: PostgresWakeDedupe },
        { provide: RUN_WATCHER_REGISTRY, useClass: PostgresRunWatcherRegistry },
        { provide: POD_REGISTRY, useClass: PostgresPodRegistry },
        { provide: POD_LIFECYCLE_OPTIONS, useValue: runtime.lifecycle },
        { provide: HARNESS_TIMING, useValue: runtime.timing },
        { provide: STREAM_LOG_RETENTION_MS, useValue: runtime.streamLogRetentionMs },
        { provide: IN_PROCESS_WAIT_MS, useValue: DEFAULT_IN_PROCESS_WAIT_MS },
        { provide: DRAIN_ORDER, useValue: 'fair' },
        Reaper,
        PodLifecycle,

        ConversationRepository,
        { provide: MODEL_DEPLOYMENT_STORE, useClass: PostgresModelDeploymentStore },
        ModelDeployments,
        UsageReports,
        { provide: CREDENTIAL_LOOKUP, useExisting: CredentialResolver },

        { provide: RESOLVE_BATCHES, useValue: runtime.resolveBatches },
        { provide: HARNESS_STORE, useClass: PostgresHarnessStore },
        { provide: TRANSCRIPT_STORE, useClass: PostgresTranscriptStore },
        { provide: CONVERSATION_INBOX, useClass: PostgresConversationInbox },
        { provide: TOOL_CALL_LEDGER, useClass: PostgresToolCallLedger },
        { provide: STREAM_LOG, useClass: PostgresStreamLog },
        { provide: MODEL_CATALOG, useClass: ModelDeploymentsCatalog },
        AiSdkModelCaller,
        CallerModelCaller,
        ModelCalls,
        { provide: MODEL_CALLER, useClass: RoutedModelCaller },
        { provide: RESOURCE_GATE, useClass: RateLimiterGate },
        // Pauses go where the fair queue is: Redis when it is Redis, so the
        // drain and the hand-outs ask Redis rather than Postgres.
        {
          provide: RUN_PAUSE_STORE,
          inject: [LIMITS_BACKEND, UNIT_OF_WORK, CLOCK],
          useFactory: (backend: LimitsBackend, uow: UnitOfWork, clock: Clock) =>
            backend.kind === 'redis' ? new RedisRunPauseStore(backend.redis, backend.prefix, clock) : new PostgresRunPauseStore(uow, clock),
        },
        {
          provide: RESOURCE_QUEUE_STORE,
          inject: [LIMITS_BACKEND, UNIT_OF_WORK, RUN_PAUSE_STORE],
          useFactory: (backend: LimitsBackend, uow: UnitOfWork, pauses: RunPauseStore) =>
            backend.kind === 'redis' ? new RedisResourceQueueStore(backend.redis, uow, backend.prefix, pauses) : new PostgresResourceQueueStore(uow),
        },
        ResourceLedger,
        ResourceAdmission,
        ResourceDrain,
        { provide: DEDUPE_STORE, useClass: PostgresDedupeStore },
        { provide: COLLECTION_STORE, useClass: PostgresCollectionStore },
        CollectionService,
        { provide: COMPACTION_POLICY_STORE, useClass: PostgresCompactionPolicyStore },
        { provide: LLM_CACHE, useClass: PostgresLlmCache },
        { provide: USAGE_LEDGER, useClass: PostgresUsageLedger },
        { provide: MODEL_HEALTH, useClass: PostgresModelHealth },
        TurnContexts,
        RouteExecutor,
        CompactionService,

        RunService,
        ConversationMessages,
        Conversations,
        VercelChat,
        DeliverExecutor,
        RunControls,
        ApprovalOverrides,
        { provide: CHILD_RUN_STARTER, useExisting: RunService },
        InterruptService,
        ToolInvoker,
        LlmExecutor,
        ExtractExecutor,
        DispatchExecutor,
        ToolRetryExecutor,
        ToolApprovedExecutor,
        CompactExecutor,
        ...WORKFLOW_NODE_EXECUTORS,
        { provide: ORCHESTRATORS, useFactory: orchestrators },
        {
          provide: EXECUTORS,
          inject: [LlmExecutor, ExtractExecutor, RouteExecutor, DeliverExecutor, DispatchExecutor, ToolRetryExecutor, ToolApprovedExecutor, CompactExecutor, ...WORKFLOW_NODE_EXECUTORS],
          useFactory: (...all: ConstructorParameters<typeof Harness>[4][string][]) => executors(all),
        },
        Harness,
        Sweeper,
        PushedWork,
        RunSignals,
        AttemptChunks,
        RunChunkReader,
        RunEventReader,
      ],
      controllers: [
        RunsController,
        InterruptsController,
        ModelCallsController,
        ToolCallsController,
        EventsController,
        RunGroupsController,
        ConversationsController,
        WorkflowsController,
        CollectionsController,
        CompactionPoliciesController,
        VercelController,
        UsageController,
        ModelsController,
        InternalController,
      ],
      exports: [RunService, RunControls, InterruptService, Harness, Sweeper, WakeDispatcher, HARNESS_STORE, TRANSCRIPT_STORE, CompactionService, ModelDeployments],
    };
  }

  configure(consumer: MiddlewareConsumer): void {
    if (this.push?.deliverOnRequests) consumer.apply(DeliverDueWakesMiddleware).forRoutes('{*path}');
  }

  async onApplicationBootstrap(): Promise<void> {
    if (this.kind === 'push') {
      // Without an always-on dispatcher this pod runs no timers at all:
      // the sweep comes from outside (`junction sweep`, `/internal/sweep`).
      if (!this.push?.runWakeDispatcher) return;
      this.dispatcher.start();
    } else if (this.kind === 'local') {
      const scheduler = this.scheduler as LocalScheduler;
      scheduler.attach(this.harness, this.drains);
      scheduler.start();
      this.logger.log('Wakes are delivered within this pod. Set JUNCTION_SCHEDULER=rabbitmq, redis or push for more than one pod.');
    } else {
      const scheduler = this.scheduler as RabbitMqScheduler | RedisScheduler;
      scheduler.attach(this.harness, this.drains);
      await scheduler.start();
    }
    // A timer on every pod; the pod holding the sweep lease is the one that sweeps.
    this.sweepTimer = setInterval(() => {
      void this.sweeper.sweepIfMine().catch((error: unknown) => this.logger.warn(`sweep failed: ${String(error)}`));
    }, 30_000);
  }

  async onApplicationShutdown(): Promise<void> {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    if (this.kind === 'local') (this.scheduler as LocalScheduler).stop();
    if (this.kind === 'rabbitmq') await (this.scheduler as RabbitMqScheduler).stop();
    if (this.kind === 'redis') await (this.scheduler as RedisScheduler).stop();
    if (this.kind === 'push') await this.dispatcher.stop();
    if (this.toolSender instanceof RabbitMqToolSender) await this.toolSender.stop();
  }
}

/** On the way out of every request, the wakes that have come due go too. See `WakeDispatcher.dispatchDueIfAny`. */
@Injectable()
class DeliverDueWakesMiddleware implements NestMiddleware {
  constructor(private readonly dispatcher: WakeDispatcher) {}

  use(_request: Request, response: Response, next: NextFunction): void {
    beforeResponseEnd(response, () => this.dispatcher.dispatchDueIfAny(), 1_000);
    next();
  }
}

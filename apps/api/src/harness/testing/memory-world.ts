import { envProviderKeysFromEnv } from '../../config.js';
import { EnvCredentialLookup } from '../../credentials/application/credential-lookup.js';
import { FakeClock } from '../../kernel/fake-clock.js';
import { SystemClock, type Clock } from '../../kernel/index.js';
import { supportedInfo } from '../../models/domain/deployments.js';
import { SUPPORTED_MODELS } from '../../models/domain/supported-models.js';
import { DispatchExecutor } from '../application/executors/dispatch.executor.js';
import { ToolRetryExecutor } from '../application/executors/tool-retry.executor.js';
import { ToolApprovedExecutor } from '../application/executors/tool-approved.executor.js';
import { CompactExecutor } from '../application/executors/compact.executor.js';
import { CompactionService } from '../application/compaction.js';
import { ExtractExecutor, LlmExecutor } from '../application/executors/llm.executor.js';
import {
  BranchNodeExecutor,
  CollectNodeExecutor,
  DedupeNodeExecutor,
  EmitEventNodeExecutor,
  ExpressionErrorExecutor,
  GuardNodeExecutor,
  HumanInputNodeExecutor,
  LlmNodeExecutor,
  MapNodeExecutor,
  RepeatNodeExecutor,
  RepeatStartExecutor,
  RepeatUntilExecutor,
  ToolNodeExecutor,
  ValueNodeExecutor,
  WaitEventNodeExecutor,
  WaitGroupNodeExecutor,
  WaitNodeExecutor,
} from '../application/executors/workflow-node.executors.js';
import { DEFAULT_HARNESS_TIMING, Harness } from '../application/harness.js';
import { DEFAULT_STREAM_LOG_RETENTION_MS } from '../application/stream-log.js';
import { MemoryUnitOfWork } from '../../database/memory-unit-of-work.js';
import { MemoryWakeDedupe } from '../infrastructure/memory/memory-wake-dedupe.js';
import { NoTurnContextFetcher, type TurnContextFetcher } from '../../plugins/application/turn-context-fetcher.js';
import { InterruptService, NoopToolCallLedger } from '../application/interrupt.service.js';
import type { ModelCatalog } from '../application/model-catalog.js';
import { PublishedEvents, type EventPublisher } from '../../event-bus/application/event-bus.js';
import { MemoryEventBus } from '../../event-bus/infrastructure/memory/memory-event-bus.js';
import { NoopResourceGate, NoopRunPauseStore, type ModelCaller, type ResourceGate } from '../application/ports.js';
import { RunSignals } from '../application/run-signals.js';
import { ToolInvoker } from '../application/tool-invoker.js';
import { RouteExecutor } from '../application/executors/route.executor.js';
import { DeliverExecutor } from '../application/executors/deliver.executor.js';
import { ConversationMessages } from '../application/conversation-messages.js';
import { Conversations } from '../application/conversations.js';
import { VercelChat } from '../application/vercel-chat.js';
import { MemoryConversationInbox } from '../infrastructure/memory/memory-conversation-inbox.js';
import { MemoryModelHealth } from '../../plugins/infrastructure/memory/memory-model-health.js';
import { PluginRegistry } from '../../plugins/application/plugin-registry.js';
import { TurnContexts } from '../application/turn-contexts.js';
import type { PluginSpec } from '@junction/shared/v1';
import { CollectionService } from '../application/collections.js';
import { executors, orchestrators } from '../application/registry.js';
import { RunControls } from '../application/run-controls.js';
import { ApprovalOverrides } from '../application/approvals.js';
import { RunService } from '../application/run.service.js';
import { MemoryCollectionStore } from '../infrastructure/memory/memory-collection-store.js';
import { MemoryCompactionPolicyStore } from '../infrastructure/memory/memory-compaction-policy-store.js';
import { MemoryDedupeStore } from '../infrastructure/memory/memory-dedupe-store.js';
import { MemoryLlmCache } from '../infrastructure/memory/memory-llm-cache.js';
import { MemoryModelCatalog } from '../infrastructure/memory/memory-model-catalog.js';
import { MemoryStreamLog } from '../infrastructure/memory/memory-stream-log.js';
import { MemoryUsageLedger } from '../infrastructure/memory/memory-usage-ledger.js';
import { RunChunkReader } from '../application/run-chunk.reader.js';
import { AttemptChunks } from '../application/attempt-chunks.js';
import { Sweeper } from '../application/sweeper.js';
import { ResourceAdmission } from '../application/resource-admission.js';
import { ResourceDrain } from '../application/resource-drain.js';
import { ResourceLedger } from '../application/resource-ledger.js';
import type { DrainOrder } from '../domain/fair-queue.js';
import { isTerminalRun } from '../domain/run.js';
import { MemoryResourceQueueStore } from '../infrastructure/memory/memory-resource-queue-store.js';
import { AiSdkModelCaller } from '../infrastructure/ai-sdk/ai-sdk-model-caller.js';
import { CallerModelCaller } from '../application/caller-model-caller.js';
import { ModelCalls } from '../application/model-calls.js';
import { RoutedModelCaller } from '../application/routed-model-caller.js';
import { LocalScheduler } from '../infrastructure/memory/local-scheduler.js';
import { MemoryHarnessStore } from '../infrastructure/memory/memory-harness-store.js';
import { MemoryTranscriptStore } from '../infrastructure/memory/memory-transcript-store.js';
import { MemoryRunWatcherRegistry } from '../infrastructure/memory/memory-run-watcher-registry.js';
import { MemoryToolHandOutStore } from '../infrastructure/memory/memory-tool-hand-out-store.js';
import { PullToolSignal, ToolLeasePolls } from '../application/pull-tool-signal.js';
import { ToolHandOuts, type ToolSender } from '../application/tool-hand-outs.js';

export interface MemoryWorldOptions {
  clock?: Clock;
  /** Defaults to the real AI SDK caller over the synthetic provider — no network, no database. */
  model?: ModelCaller;
  catalog?: ModelCatalog;
  /** Subscribe to it before starting runs to see what the harness publishes. */
  bus?: MemoryEventBus;
  /** Grants everything unless a test supplies one. */
  gate?: ResourceGate;
  drainOrder?: DrainOrder;
  /** The install's plugins, by name. */
  plugins?: Record<string, PluginSpec>;
  /** How queued tool calls reach workers. Pull, over the world's bus, unless a test supplies one. */
  toolSender?: ToolSender;
  toolLeaseMs?: number;
  /** Answers context plugins' requests. None: a run that names one fails its turn. */
  contextFetcher?: TurnContextFetcher;
}

/**
 * The whole harness on the in-memory adapters.
 *
 * The same graph `HarnessModule` builds, minus Postgres and minus a scheduler
 * that survives the pod. Two things use it: the test suite, with a
 * scripted model and a fake clock, and `junction sim`, with the real AI SDK
 * driving the synthetic provider and the system clock. Keeping it in `src`
 * rather than `test` is what makes the second possible.
 */
export function memoryWorld(options: MemoryWorldOptions = {}) {
  const clock = options.clock ?? new SystemClock();
  const store = new MemoryHarnessStore(clock);
  const transcript = new MemoryTranscriptStore();
  const scheduler = new LocalScheduler(clock);
  const catalog = options.catalog ?? seededCatalog();
  const model = options.model ?? new AiSdkModelCaller(new EnvCredentialLookup(envProviderKeysFromEnv()));
  const streamLog = new MemoryStreamLog(
    () => clock.now().getTime(),
    async (runId) => {
      const run = await store.getRun(runId);
      return !run || isTerminalRun(run.status);
    },
  );
  const uow = new MemoryUnitOfWork();
  // Nothing rolls back in memory, so nothing to wait for: the bus is the
  // publisher, told of what goes out as `AfterCommitPublisher` tells it.
  const bus = options.bus ?? new MemoryEventBus();
  const published = new PublishedEvents();
  const publisher: EventPublisher = {
    publish: async (events) => {
      published.notify(events);
      await bus.publish(events);
    },
    signal: (events) => bus.signal(events),
  };
  const ledger = new NoopToolCallLedger();

  const gate = options.gate ?? new NoopResourceGate();
  const queue = new MemoryResourceQueueStore(store);
  const resources = new ResourceLedger(store, gate, queue, scheduler);
  const compaction = new CompactionService(new MemoryCompactionPolicyStore(), catalog);
  const plugins = new PluginRegistry(options.plugins ?? {});
  // Pauses live in Postgres or Redis; their tests run there.
  const pauses = new NoopRunPauseStore();
  const runs = new RunService(store, scheduler, transcript, publisher, clock, pauses, compaction, plugins);
  const toolHandOutStore = new MemoryToolHandOutStore(store);
  const toolHandOuts = new ToolHandOuts(
    toolHandOutStore,
    options.toolSender ?? new PullToolSignal(bus),
    { leaseMs: options.toolLeaseMs ?? 5 * 60_000 },
    clock,
    pauses,
    uow,
    gate,
  );
  const toolLeasePolls = new ToolLeasePolls(bus);
  const controls = new RunControls(store, pauses, scheduler, queue, toolHandOuts, publisher);
  const interrupts = new InterruptService(store, scheduler, transcript, ledger, runs, publisher, clock, resources, toolHandOuts);
  const approvals = new ApprovalOverrides(store, transcript, interrupts, publisher, toolHandOuts);
  const cache = new MemoryLlmCache();
  const usage = new MemoryUsageLedger(() => clock.now());
  const health = new MemoryModelHealth();
  const watchers = new MemoryRunWatcherRegistry(() => clock.now().getTime());
  const signals = new RunSignals(bus, watchers, published);
  const contexts = new TurnContexts(options.contextFetcher ?? new NoTurnContextFetcher());
  // A model on the caller provider goes to the caller; every other to `model`.
  const models = new RoutedModelCaller(model, new CallerModelCaller(interrupts, store, streamLog));
  const modelCalls = new ModelCalls(interrupts, streamLog);
  const llm = new LlmExecutor(models, catalog, transcript, streamLog, signals, cache, usage, health, contexts);
  const extract = new ExtractExecutor(models, catalog, transcript, streamLog, signals, cache, usage, health, contexts);
  const route = new RouteExecutor(models, catalog, transcript, usage, contexts);
  const inbox = new MemoryConversationInbox(transcript, () => clock.now());
  const messages = new ConversationMessages(inbox, store, transcript, runs, scheduler, publisher, uow);
  const deliver = new DeliverExecutor(inbox, transcript, publisher);
  const invoker = new ToolInvoker(interrupts, runs, ledger, toolHandOuts);
  const dispatch = new DispatchExecutor(invoker, transcript);
  const collections = new CollectionService(new MemoryCollectionStore(clock), runs, clock);
  const nodeExecutors = [
    new ValueNodeExecutor(),
    new GuardNodeExecutor(),
    new BranchNodeExecutor(),
    new MapNodeExecutor(),
    new RepeatNodeExecutor(),
    new RepeatStartExecutor(interrupts),
    new RepeatUntilExecutor(),
    new ExpressionErrorExecutor(),
    new LlmNodeExecutor(invoker),
    new ToolNodeExecutor(invoker),
    new HumanInputNodeExecutor(interrupts),
    new WaitNodeExecutor(interrupts),
    new WaitEventNodeExecutor(interrupts),
    new WaitGroupNodeExecutor(interrupts),
    new EmitEventNodeExecutor(interrupts),
    new DedupeNodeExecutor(new MemoryDedupeStore()),
    new CollectNodeExecutor(collections),
  ];
  // No waiting in the pod on a fake clock: a step booked ahead is woken at its time.
  const admission = new ResourceAdmission(store, queue, gate, interrupts, scheduler, clock, resources, 0);
  const dedupe = new MemoryWakeDedupe();
  const drains = new ResourceDrain(store, queue, gate, interrupts, scheduler, clock, bus.podId, options.drainOrder ?? 'fair');
  const toolRetry = new ToolRetryExecutor(interrupts);
  const toolApproved = new ToolApprovedExecutor(interrupts);
  const compact = new CompactExecutor(models, catalog, transcript, usage, contexts);
  const harness = new Harness(
    store,
    transcript,
    scheduler,
    orchestrators(),
    executors([llm, extract, route, deliver, dispatch, toolRetry, toolApproved, compact, ...nodeExecutors]),
    interrupts,
    runs,
    publisher,
    clock,
    admission,
    bus,
    pauses,
    bus.podId,
    DEFAULT_HARNESS_TIMING,
    signals,
    messages,
  );
  scheduler.attach(harness, drains);
  const sweeper = new Sweeper(store, scheduler, harness, clock, collections, queue, resources, cache, dedupe, watchers, streamLog, DEFAULT_STREAM_LOG_RETENTION_MS, usage, toolHandOuts);
  const conversations = new Conversations(runs, messages, transcript, store, catalog);
  const chats = new VercelChat(runs, interrupts, approvals, messages, signals, transcript, store);
  const turns = new AttemptChunks(streamLog, transcript);
  const stream = new RunChunkReader(store, turns, signals);

  return {
    clock,
    store,
    transcript,
    scheduler,
    model,
    catalog,
    streamLog,
    turns,
    bus,
    signals,
    watchers,
    runs,
    inbox,
    messages,
    conversations,
    chats,
    controls,
    interrupts,
    modelCalls,
    approvals,
    harness,
    sweeper,
    stream,
    collections,
    queue,
    admission,
    drains,
    compaction,
    cache,
    usage,
    health,
    toolHandOuts,
    toolHandOutStore,
    toolLeasePolls,
  };
}

export type MemoryWorld = ReturnType<typeof memoryWorld>;

/** Every supported model, so `synthetic-toolcaller` and friends resolve offline. */
export function seededCatalog(): MemoryModelCatalog {
  return new MemoryModelCatalog(SUPPORTED_MODELS.map(supportedInfo));
}

export { FakeClock };

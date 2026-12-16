import type {
  ApprovalOverride,
  ApproveManyBody,
  ApproveManyResult,
  RunApprovals,
  SetConversationApprovalsResult,
  SetRunApprovalsResult,
  VercelChatBody,
  CancelConversationResult,
  LeaseToolCallsBody,
  LeaseToolCallsResult,
  ModelCallChunksBody,
  ModelCallChunksResult,
  RenewToolCallResult,
  ResolveInterruptResult,
  ToolWorkBatch,
  CompactConversationBody,
  CompactConversationResult,
  CompactionPolicy,
  Conversation,
  ConversationDetail,
  CreateConversationBody,
  DefinitionProblem,
  Interrupt,
  ProcessKind,
  PutPolicyBody,
  RateLimitPolicy,
  ResolvedPolicy,
  Run,
  RunDetail,
  RunStatus,
  RunEvent,
  SendMessageBody,
  SendMessageResult,
  StartRunBody,
  StartRunsBody,
  StartRunsResult,
  StoredCompactionPolicy,
  UIMessage,
  WorkflowDefinition,
} from '@junction/shared/v1';
import { TENANT_HEADER } from '@junction/shared/v1';
import type { UIMessageChunk } from 'ai';
import type { AgentSpec } from './agent.js';
import { JunctionAgent } from './ai-sdk.js';
import { answerModelCall, type CallerModels } from './model-calls.js';
import { ToolError, handlersOf, type ToolHandler, type ToolSpec } from './tools.js';
import type { WorkflowSpec } from './workflow.js';
import { lambdaHandler, servePull, type LambdaHandlerOptions, type PullWorkerOptions, type ToolWorker, type WorkerClient } from './workers.js';

export interface JunctionOptions {
  /** The service key, `JUNCTION_API_KEY`. */
  apiKey: string;
  /** Defaults to http://localhost:3002. */
  baseUrl?: string;
  fetch?: typeof fetch;
}

/** A non-2xx answer. `problems` is set for a 422 about a definition. */
export class JunctionError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly problems: DefinitionProblem[] = [],
  ) {
    super(message);
    this.name = 'JunctionError';
  }
}

/** What starts an agent: a prompt, or messages to begin (or continue) its conversation with. */
export type AgentInput = { prompt: string; messages?: never } | { messages: UIMessage[]; prompt?: never };

export interface StartOptions {
  /** Continue this conversation rather than starting a new one. */
  conversationId?: string;
  idempotencyKey?: string;
  groupKey?: string;
  /** 0 to 9, default 0: higher goes first among this tenant's runs for capacity, and among a queue's calls for workers. Children inherit it. */
  priority?: number;
  metadata?: Record<string, unknown>;
  /**
   * Sends the run's direct tool calls to this tool queue, for workers
   * (`workers.serve`) to run, rather than resolving them here. A tool's own
   * `queue` wins over it.
   */
  toolQueue?: string;
}

export interface FollowOptions {
  /** Resolves tool calls with these tools' handlers. Others are left for whoever else resolves them. */
  tools?: readonly ToolSpec<unknown, unknown>[];
  /** Answers `model_call`s for these models with this process's own. Others are left for whoever else answers them. */
  models?: CallerModels;
  signal?: AbortSignal;
  /** Every event, as `runs.attach` yields it, for progress or a UI. */
  onEvent?: (event: RunEvent) => void;
}

/** A finished run, with its output typed. */
export interface RunResult<O> {
  run: RunDetail;
  output: O;
}

const RECONNECT_MS = [250, 1_000, 2_000, 5_000];
const TERMINAL = new Set(['completed', 'failed', 'cancelled']);

/** The key, the base URL and the fetcher: shared by the service client and every tenant client made from it. */
class Transport {
  private readonly baseUrl: string;
  private readonly fetcher: typeof fetch;

  constructor(private readonly options: JunctionOptions) {
    this.baseUrl = (options.baseUrl ?? 'http://localhost:3002').replace(/\/$/, '');
    this.fetcher = options.fetch ?? fetch;
  }

  /** The key, and the tenant when the request is one tenant's. */
  fetch(path: string, init: RequestInit & { headers?: Record<string, string> }, tenant: string | null): Promise<Response> {
    const headers = { authorization: `Bearer ${this.options.apiKey}`, ...(tenant ? { [TENANT_HEADER]: tenant } : {}), ...init.headers };
    return this.fetcher(`${this.baseUrl}${path}`, { ...init, headers });
  }

  async request<T>(method: string, path: string, tenant: string | null, body?: unknown, signal?: AbortSignal): Promise<T> {
    const response = await this.fetch(
      path,
      {
        method,
        headers: body === undefined ? {} : { 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        ...(signal ? { signal } : {}),
      },
      tenant,
    );
    if (!response.ok) throw await errorOf(response);
    const text = await response.text();
    return (text ? JSON.parse(text) : undefined) as T;
  }
}

/**
 * The service: one key, every tenant. This is what a worker holds, since a
 * queue is the install's and its calls come from any tenant, each naming its
 * own. Everything tenant-shaped, runs, agents, conversations, policies, is
 * on the client `tenant(id)` returns, so the tenant a request is for is named
 * at one place per request and cannot be left out.
 */
export class Junction {
  private readonly transport: Transport;

  constructor(options: JunctionOptions) {
    this.transport = new Transport(options);
  }

  /**
   * A client for one tenant, named as `Junction-Tenant` on each of its
   * requests; the first request naming a tenant creates it. It holds nothing
   * but the name, so make one per request.
   */
  tenant(id: string): TenantClient {
    return new TenantClient(this.transport, id);
  }

  /** Tool calls on queues, from a worker's side, across every tenant. `workers.serve` is built on these. */
  readonly toolCalls = {
    /** Leases up to `max` calls waiting on the queues for `leaseMs`, from any tenant, each naming the tenant to resolve with. */
    lease: async (body: LeaseToolCallsBody, signal?: AbortSignal): Promise<LeaseToolCallsResult> => {
      try {
        return await this.transport.request<LeaseToolCallsResult>('POST', '/v1/tool-calls/lease', null, body, signal);
      } catch (error) {
        if (signal?.aborted) return { calls: [] };
        throw error;
      }
    },
    /** Keeps a call while it runs, as its tenant's. `held: false` once it is no longer this worker's. */
    renew: (interruptId: string, leaseMs: number | undefined, tenantId: string): Promise<RenewToolCallResult> =>
      this.transport.request('POST', `/v1/tool-calls/${encodeURIComponent(interruptId)}/renew`, tenantId, leaseMs === undefined ? {} : { leaseMs }),
  };

  readonly interrupts = {
    /**
     * Resolves a call as its tenant's, the one it came with. `applied` is
     * false when it had already been resolved; `handout` is the worker's
     * `ToolWork.handout`, so a result sent again comes back `replayed`.
     */
    resolve: (id: string, resolution: Record<string, unknown>, resolvedBy: string | undefined, tenantId: string, handout?: number): Promise<ResolveInterruptResult> =>
      this.transport.request('POST', `/v1/interrupts/${encodeURIComponent(id)}/resolve`, tenantId, {
        resolution,
        ...(resolvedBy ? { resolvedBy } : {}),
        ...(handout !== undefined ? { handout } : {}),
      }),
  };

  /**
   * Running tools for runs that send their calls to a queue, in a process of
   * their own, for every tenant: `serve` leases them from the API;
   * `lambdaHandler` takes the invokes of a deployment that delivers through
   * Lambda. A deployment that delivers through RabbitMQ is served with
   * `serveRabbitMq` from `@junction/sdk/rabbitmq`, one through Redis with
   * `serveRedis` from `@junction/sdk/redis`.
   */
  readonly workers = {
    serve: (options: PullWorkerOptions): ToolWorker => servePull(this, options),
    lambdaHandler: (options: LambdaHandlerOptions): ((event: ToolWorkBatch) => Promise<void>) => lambdaHandler(this, options),
  };
}

/**
 * One tenant's view of the API: its workflows, agents, conversations,
 * policies and the runs they become. Made by `Junction.tenant(id)`.
 */
export class TenantClient {
  constructor(
    private readonly transport: Transport,
    readonly tenantId: string,
  ) {}

  readonly workflows = {
    /** Checks the definition without running it. */
    validate: (spec: WorkflowSpec<unknown, unknown>): Promise<{ valid: boolean; problems: DefinitionProblem[] }> =>
      this.request('POST', '/v1/workflows/validate', spec.definition),
    /** Starts a run of the workflow, whose input type checks `input`, and returns at once; follow it with `runs.attach` or `runs.follow`. */
    start: <I>(spec: WorkflowSpec<I, unknown>, options: { input: I } & StartOptions): Promise<RunDetail> => {
      const { input, ...rest } = options;
      const body: StartRunBody = { ...rest, input, definition: spec.definition as WorkflowDefinition };
      return this.request('POST', '/v1/runs', body);
    },
    /** Starts the workflow and waits for it, resolving its tool calls with the handlers of the tools it uses. */
    run: async <I, O>(spec: WorkflowSpec<I, O>, options: { input: I } & StartOptions & Omit<FollowOptions, 'tools'>): Promise<RunResult<O>> => {
      const { signal, onEvent, models, ...start } = options;
      const run = await this.workflows.start(spec, start);
      const done = await this.finish(run.id, start, { tools: spec.tools, models, signal, onEvent });
      return { run: done, output: done.output as O };
    },
  };

  readonly agents = {
    /** Starts an agent run and returns at once; follow it with `runs.attach` or `runs.follow`. */
    start: (spec: AgentSpec<unknown>, options: AgentInput & StartOptions): Promise<RunDetail> => {
      const { prompt, messages, ...rest } = options;
      const body: StartRunBody = { ...rest, definition: spec.definition, input: messages ? { messages } : { prompt } };
      return this.request('POST', '/v1/runs', body);
    },
    /**
     * Runs an agent to its answer, running its tools' handlers (sub-agents'
     * included) whenever it calls them. The output is the parsed `output`
     * object when the agent has a schema, else its final text.
     */
    run: async <O>(spec: AgentSpec<O>, options: AgentInput & StartOptions & Omit<FollowOptions, 'tools'>): Promise<RunResult<O>> => {
      const { signal, onEvent, models, ...start } = options;
      const run = await this.agents.start(spec, start);
      const done = await this.finish(run.id, start, { tools: spec.tools, models, signal, onEvent });
      return { run: done, output: answerOf(done.output) as O };
    },
  };

  readonly runs = {
    /**
     * Many runs of the workflow in one request, up to `START_BATCH_MAX`: the
     * definition sent once, and each run its own input and key. In the order
     * given, each `created` or the run its key already started.
     */
    startMany: <I>(
      workflow: WorkflowSpec<I, unknown>,
      options: { runs: { input: I; idempotencyKey?: string; metadata?: Record<string, unknown> }[] } & Omit<StartOptions, 'conversationId' | 'idempotencyKey'>,
    ): Promise<StartRunsResult> => {
      const body: StartRunsBody = { ...options, definition: workflow.definition as WorkflowDefinition };
      return this.request('POST', '/v1/runs/batch', body);
    },
    get: (id: string): Promise<RunDetail> => this.request('GET', `/v1/runs/${encodeURIComponent(id)}`),
    /** Newest first. `process` is a process's name: every run of one agent or workflow. */
    list: (filter: { process?: string; kind?: ProcessKind; status?: RunStatus[]; limit?: number } = {}): Promise<Run[]> => {
      const query = new URLSearchParams();
      if (filter.process) query.set('process', filter.process);
      if (filter.kind) query.set('kind', filter.kind);
      if (filter.status?.length) query.set('status', filter.status.join(','));
      if (filter.limit !== undefined) query.set('limit', String(filter.limit));
      const search = query.toString();
      return this.request('GET', `/v1/runs${search ? `?${search}` : ''}`);
    },
    /** Interrupts open anywhere under this run: tool calls to resolve, approvals, questions for a person. */
    interrupts: (id: string): Promise<Interrupt[]> => this.request('GET', `/v1/runs/${encodeURIComponent(id)}/interrupts`),
    cancel: (id: string, reason?: string): Promise<Run> => this.request('POST', `/v1/runs/${encodeURIComponent(id)}/cancel`, { reason }),
    /**
     * Which tools ask first from now on, for the run's root and everything
     * under it: `{ allow: '*' }` is "approve all". `set` replaces the tree's
     * override and approves what was waiting on a tool it allows; `clear`
     * goes back to the definitions' rules. Attached readers see an
     * `approvals` event either way.
     */
    approvals: {
      get: (id: string): Promise<{ rootRunId: string; approvals: RunApprovals | null }> => this.request('GET', `/v1/runs/${encodeURIComponent(id)}/approvals`),
      set: (id: string, override: ApprovalOverride): Promise<SetRunApprovalsResult> => this.request('PUT', `/v1/runs/${encodeURIComponent(id)}/approvals`, override),
      clear: (id: string): Promise<SetRunApprovalsResult> => this.request('DELETE', `/v1/runs/${encodeURIComponent(id)}/approvals`),
    },
    /**
     * The run and everything under it as it happens: child agents,
     * sub-workflows, sub-agents. A snapshot first (then `ready`), then every
     * change to a run, step or interrupt, model output as it streams, and
     * `end` when the run finishes. A dropped connection is reconnected, and a
     * reconnect starts from a fresh snapshot, so events may repeat: apply
     * them as state, not as increments.
     */
    attach: (id: string, options: { signal?: AbortSignal } = {}): AsyncGenerator<RunEvent> => this.attachTo(id, options),
    /**
     * Follows the run to its end, resolving the tool calls whose tools have
     * handlers, and returns the finished run. Calls it has no handler for are
     * left open for whoever resolves them: a person, another process, a UI.
     */
    follow: (id: string, options: FollowOptions = {}): Promise<RunDetail> => this.followTo(id, options),
    /**
     * Waits for the run to end and returns it, resolving nothing: a long
     * poll on `GET /v1/runs/{id}/wait`, which wakes on the run's status
     * alone. For a run whose tool calls go to workers.
     */
    waitForEnd: (id: string, options: { signal?: AbortSignal } = {}): Promise<RunDetail> => this.pollToEnd(id, options.signal),
  };

  /** This tenant's tool calls on queues, from a worker's side. `workers.serve` is built on these. */
  readonly toolCalls = {
    /** Leases up to `max` of this tenant's calls waiting on the queues for `leaseMs`; waits up to `waitMs` when none are. */
    lease: async (body: LeaseToolCallsBody, signal?: AbortSignal): Promise<LeaseToolCallsResult> => {
      try {
        return await this.request<LeaseToolCallsResult>('POST', '/v1/tool-calls/lease', body, signal);
      } catch (error) {
        if (signal?.aborted) return { calls: [] };
        throw error;
      }
    },
    /** Keeps a call while it runs. `held: false` once it is no longer this worker's. */
    renew: (interruptId: string, leaseMs?: number): Promise<RenewToolCallResult> =>
      this.request('POST', `/v1/tool-calls/${encodeURIComponent(interruptId)}/renew`, leaseMs === undefined ? {} : { leaseMs }),
  };

  /** Workers for this tenant's calls alone. A worker for every tenant's is the service client's (`Junction.workers`). */
  readonly workers = {
    serve: (options: PullWorkerOptions): ToolWorker => servePull(this.asWorker(), options),
    lambdaHandler: (options: LambdaHandlerOptions): ((event: ToolWorkBatch) => Promise<void>) => lambdaHandler(this.asWorker(), options),
  };

  readonly interrupts = {
    /**
     * Resolves an interrupt. `applied` is false when it had already been
     * resolved. `handout` is a worker's `ToolWork.handout`, so a result it
     * sends again comes back `replayed` rather than not applied.
     */
    resolve: (id: string, resolution: Record<string, unknown>, resolvedBy?: string, handout?: number): Promise<ResolveInterruptResult> =>
      this.request('POST', `/v1/interrupts/${encodeURIComponent(id)}/resolve`, {
        resolution,
        ...(resolvedBy ? { resolvedBy } : {}),
        ...(handout !== undefined ? { handout } : {}),
      }),
    /** A `model_call`'s answer as it streams: AI SDK UI message chunks, `seq` the first one's place from 1. */
    chunks: (id: string, body: ModelCallChunksBody): Promise<ModelCallChunksResult> => this.request('POST', `/v1/interrupts/${encodeURIComponent(id)}/chunks`, body),
    approve: (id: string, options: { approved: boolean; reason?: string; resolvedBy?: string }) =>
      this.interrupts.resolve(id, { approved: options.approved, ...(options.reason ? { reason: options.reason } : {}) }, options.resolvedBy),
    /**
     * One answer for many approvals: `ids`, or every approval waiting under
     * `runId`'s tree, for `tools` when given. Once: calls after still ask,
     * unless a run's `approvals` override says otherwise.
     */
    approveMany: (body: ApproveManyBody): Promise<ApproveManyResult> => this.request('POST', '/v1/interrupts/approve', body),
  };

  /**
   * The history agent runs read and append to. Turns are taken by an agent
   * run with a `conversationId`, or through `agent(spec)` and `vercelChat`.
   */
  readonly conversations = {
    create: (body: CreateConversationBody = {}): Promise<Conversation> => this.request('POST', '/v1/conversations', body),
    get: (id: string): Promise<ConversationDetail> => this.request('GET', `/v1/conversations/${encodeURIComponent(id)}`),
    messages: (id: string): Promise<UIMessage[]> => this.request('GET', `/v1/conversations/${encodeURIComponent(id)}/messages`),
    /**
     * A message for the conversation, whatever its run is doing: `queue`d
     * behind it (the default), `steer`ed into its next turn, or sent `now`
     * in its place. With nothing going, it starts a run. `runId` is the run
     * that will read it.
     */
    send: (id: string, message: SendMessageBody['message'] | string, options: Omit<SendMessageBody, 'message'> = {}): Promise<SendMessageResult> =>
      this.request('POST', `/v1/conversations/${encodeURIComponent(id)}/messages`, {
        message: typeof message === 'string' ? { role: 'user', parts: [{ type: 'text', text: message }] } : message,
        ...options,
      }),
    /** Takes back a message no run has read yet. A 409 once one has. */
    unsend: (id: string, messageId: string): Promise<void> =>
      this.request('DELETE', `/v1/conversations/${encodeURIComponent(id)}/messages/${encodeURIComponent(messageId)}`),
    /** `drop`: what was sent and is still waiting goes too. */
    cancel: (id: string, reason?: string, options: { drop?: boolean } = {}): Promise<CancelConversationResult> =>
      this.request('POST', `/v1/conversations/${encodeURIComponent(id)}/cancel`, { reason, ...options }),
    /** Which tools ask first in every run on the conversation, kept for the messages after. A run's own override wins over it. */
    approvals: {
      get: (id: string): Promise<{ conversationId: string; override: ApprovalOverride | null }> => this.request('GET', `/v1/conversations/${encodeURIComponent(id)}/approvals`),
      set: (id: string, override: ApprovalOverride): Promise<SetConversationApprovalsResult> =>
        this.request('PUT', `/v1/conversations/${encodeURIComponent(id)}/approvals`, override),
      clear: (id: string): Promise<SetConversationApprovalsResult> => this.request('DELETE', `/v1/conversations/${encodeURIComponent(id)}/approvals`),
    },
    /** Compacts now, whatever the size: the way on after a run fails with `context_overflow`. */
    compact: (id: string, body: CompactConversationBody = {}): Promise<CompactConversationResult> =>
      this.request('POST', `/v1/conversations/${encodeURIComponent(id)}/compact`, body),
  };

  /**
   * How conversations are compacted. A definition names one with
   * `compaction: { kind: 'named', name }`; the one named `default` applies wherever
   * a definition names none.
   */
  readonly compactionPolicies = {
    put: (name: string, policy: CompactionPolicy): Promise<StoredCompactionPolicy> =>
      this.request('PUT', `/v1/compaction-policies/${encodeURIComponent(name)}`, { policy }),
    get: (name: string): Promise<StoredCompactionPolicy> => this.request('GET', `/v1/compaction-policies/${encodeURIComponent(name)}`),
    list: (): Promise<StoredCompactionPolicy[]> => this.request('GET', '/v1/compaction-policies'),
    delete: (name: string): Promise<void> => this.request('DELETE', `/v1/compaction-policies/${encodeURIComponent(name)}`),
  };

  /**
   * The tenant's rate-limit policies over resource keys (`docs/metering.md`):
   * its own over the install's defaults, which one a key resolves to, and
   * the writes. A write is refused for a tenant the deployment config lists.
   */
  readonly policies = {
    list: (): Promise<RateLimitPolicy[]> => this.request('GET', '/v1/policies'),
    /** Which policy a key lands on, and how full its bucket is: the match the limiter makes. */
    resolve: (key: string): Promise<ResolvedPolicy> => this.request('GET', `/v1/policies/resolve?key=${encodeURIComponent(key)}`),
    /** Writes the tenant's policy for a pattern, replacing one that is there. The pattern is under the tenant. */
    put: (policy: PutPolicyBody): Promise<RateLimitPolicy> => this.request('PUT', '/v1/policies', policy),
    delete: (pattern: string): Promise<void> => this.request('DELETE', `/v1/policies?pattern=${encodeURIComponent(pattern)}`),
  };

  /**
   * The agent as an AI SDK `Agent` (`agent-v1`): `generate`, `stream`, and
   * a fit for `createAgentUIStreamResponse` and route handlers returning
   * `toUIMessageStreamResponse()`.
   */
  agent<O>(spec: AgentSpec<O>, options: { id?: string } = {}): JunctionAgent<O> {
    return new JunctionAgent(this, spec, options);
  }

  /**
   * Starts an agent run over UI messages and opens its UI message stream.
   * What `JunctionAgent` is built on; call that instead.
   */
  async vercelChat(body: VercelChatBody, signal?: AbortSignal): Promise<{ runId: string; conversationId: string; chunks: AsyncIterable<UIMessageChunk> }> {
    const response = await this.transport.fetch(
      '/v1/vercel/chat',
      { method: 'POST', headers: { accept: 'text/event-stream', 'content-type': 'application/json' }, body: JSON.stringify(body), ...(signal ? { signal } : {}) },
      this.tenantId,
    );
    if (!response.ok) throw await errorOf(response);
    if (!response.body) throw new JunctionError(response.status, 'no_stream', 'The agent response had no body.');
    return {
      runId: response.headers.get('x-junction-run-id') ?? '',
      conversationId: response.headers.get('x-junction-conversation-id') ?? '',
      chunks: sse(response.body) as AsyncIterable<UIMessageChunk>,
    };
  }

  private async *attachTo(id: string, options: { signal?: AbortSignal }): AsyncGenerator<RunEvent> {
    for (let failures = 0; ; ) {
      if (options.signal?.aborted) return;
      let response: Response;
      try {
        response = await this.transport.fetch(
          `/v1/runs/${encodeURIComponent(id)}/events`,
          { headers: { accept: 'text/event-stream' }, ...(options.signal ? { signal: options.signal } : {}) },
          this.tenantId,
        );
      } catch (error) {
        if (options.signal?.aborted) return;
        if (failures >= RECONNECT_MS.length) throw error;
        await sleep(RECONNECT_MS[failures++] ?? 5_000);
        continue;
      }
      if (!response.ok) throw await errorOf(response);
      if (!response.body) throw new JunctionError(response.status, 'no_stream', 'The events response had no body.');

      for await (const event of sse(response.body)) {
        failures = 0;
        yield event as RunEvent;
        if ((event as RunEvent).type === 'end') return;
      }
      // The stream ended without `end`: the connection dropped. Again, from a fresh snapshot.
      if (options.signal?.aborted) return;
      if (failures >= RECONNECT_MS.length) throw new JunctionError(0, 'disconnected', `Lost the event stream for run ${id}.`);
      await sleep(RECONNECT_MS[failures++] ?? 5_000);
    }
  }

  /**
   * How `run` waits. With a `toolQueue`, every direct tool call goes to
   * workers and there is nothing here to resolve, so it only waits for the
   * end (`runs.waitForEnd`). Otherwise, or when the caller wants every
   * event, it follows the run (`runs.follow`).
   */
  private finish(id: string, start: StartOptions, options: FollowOptions): Promise<RunDetail> {
    if (start.toolQueue !== undefined && !options.onEvent && !options.models) return this.runs.waitForEnd(id, { signal: options.signal });
    return this.runs.follow(id, options);
  }

  private async pollToEnd(id: string, signal?: AbortSignal): Promise<RunDetail> {
    for (let failures = 0; ; ) {
      if (signal?.aborted) throw signal.reason ?? new Error('aborted');
      try {
        const run = await this.request<RunDetail>('GET', `/v1/runs/${encodeURIComponent(id)}/wait?timeoutMs=30000`, undefined, signal);
        failures = 0;
        if (TERMINAL.has(run.status)) return run;
      } catch (error) {
        if (signal?.aborted || (error instanceof JunctionError && error.status > 0 && error.status < 500) || failures >= RECONNECT_MS.length) throw error;
        await sleep(RECONNECT_MS[failures++] ?? 5_000);
      }
    }
  }

  private async followTo(id: string, options: FollowOptions): Promise<RunDetail> {
    const handlers = handlersOf(options.tools ?? []);
    const resolving = new Map<string, Promise<void>>();
    const controller = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
    try {
      for await (const event of this.attachTo(id, { signal })) {
        options.onEvent?.(event);
        if (event.type === 'interrupt') {
          const handler = callable(event.interrupt, handlers);
          // Keyed by attempt: a call the caller asked to retry comes back under the same interrupt.
          const key = `${event.interrupt.id}#${String(event.interrupt.payload.attempt ?? 1)}`;
          if (handler && !resolving.has(key)) resolving.set(key, this.resolveCall(event.interrupt, handler, signal));
          const model = event.interrupt.kind === 'model_call' && event.interrupt.status === 'open' ? options.models?.[String(event.interrupt.payload.modelId)] : undefined;
          if (model && !resolving.has(event.interrupt.id)) {
            resolving.set(event.interrupt.id, answerModelCall(event.interrupt, model, this.interrupts, signal));
          }
        }
        if (event.type === 'end') break;
      }
      await Promise.all(resolving.values());
      return await this.runs.get(id);
    } finally {
      controller.abort();
    }
  }

  /** Runs one handler and resolves its call: the result, or the error, with any retry and usage it asked for. */
  private async resolveCall(interrupt: Interrupt, handler: ToolHandler<unknown, unknown>, signal: AbortSignal): Promise<void> {
    let resolution: Record<string, unknown>;
    try {
      resolution = { outcome: 'success', output: (await handler(interrupt.payload.input, { interrupt, signal })) ?? null };
    } catch (error) {
      if (signal.aborted) return;
      resolution = {
        outcome: 'error',
        errorText: error instanceof Error ? error.message : String(error),
        ...(error instanceof ToolError && error.options.retry ? { retry: error.options.retry } : {}),
        ...(error instanceof ToolError && error.options.usage ? { usage: error.options.usage } : {}),
      };
    }
    await this.interrupts.resolve(interrupt.id, resolution, 'sdk');
  }

  /** A worker's view of this tenant: its calls alone, resolved as its own whatever tenant a call names. */
  private asWorker(): WorkerClient {
    return {
      toolCalls: { lease: this.toolCalls.lease, renew: (interruptId, leaseMs) => this.toolCalls.renew(interruptId, leaseMs) },
      interrupts: { resolve: (id, resolution, resolvedBy, _tenantId, handout) => this.interrupts.resolve(id, resolution, resolvedBy, handout) },
    };
  }

  private request<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    return this.transport.request<T>(method, path, this.tenantId, body, signal);
  }
}

/** A tool call that is out with the caller now and has a handler here. One on a queue is its workers'. */
function callable(interrupt: Interrupt, handlers: Map<string, ToolHandler<unknown, unknown>>): ToolHandler<unknown, unknown> | undefined {
  if (interrupt.kind !== 'tool_call' || interrupt.status !== 'open') return undefined;
  if (typeof interrupt.payload.queue === 'string') return undefined;
  if (interrupt.payload.awaitingApproval === true || interrupt.payload.awaitingRetry === true) return undefined;
  return handlers.get(String(interrupt.payload.toolName));
}

/** An agent run's answer: its structured output when it has one, else its final text. */
function answerOf(output: unknown): unknown {
  if (output && typeof output === 'object' && !Array.isArray(output)) {
    const record = output as { structured?: unknown; text?: unknown };
    if ('structured' in record) return record.structured;
    if (typeof record.text === 'string') return record.text;
  }
  return output;
}

async function errorOf(response: Response): Promise<JunctionError> {
  const text = await response.text();
  const parsed = (text ? safeJson(text) : {}) as { error?: string; message?: string; problems?: DefinitionProblem[] };
  return new JunctionError(response.status, parsed.error ?? 'error', parsed.message ?? response.statusText, parsed.problems ?? []);
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

/** Server-sent events: each event's `data:` lines, parsed as JSON. */
async function* sse(body: ReadableStream<Uint8Array>): AsyncGenerator<unknown> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      let boundary = buffer.indexOf('\n\n');
      while (boundary !== -1) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const data = block
          .split('\n')
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trimStart())
          .join('\n');
        if (data && data !== '[DONE]') yield JSON.parse(data);
        boundary = buffer.indexOf('\n\n');
      }
    }
  } catch {
    // An aborted or dropped connection ends the stream; the caller decides whether to reconnect.
    return;
  } finally {
    reader.releaseLock();
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

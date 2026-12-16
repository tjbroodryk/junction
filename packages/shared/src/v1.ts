/* ── @junction/shared/v1 ───────────────────────────────────────────────────
   Wire contract for the /v1 surface. junction runs processes (agents,
   workflows, tools) durably and never executes a tool: a tool call is a
   durable state the caller resolves rather than a function that blocks.

   Both sides compile against this file: the API, the SDK, and
   `@junction/loadgen`, which drives the service through nothing else.
   ─────────────────────────────────────────────────────────────────────── */

import type { UIMessage } from 'ai';

// ── shared primitives ─────────────────────────────────────────────────────

/**
 * The model hosts this product can speak to.
 *
 * A runtime array as well as a type, because callers validate against it — a
 * second hand-written enum in a client is exactly the copy that drifts.
 *
 * `synthetic` is a first-class member and not a test fixture: it emits a
 * scripted stream and never opens a socket, which is what makes the service
 * load-testable and what lets a customer build against a deterministic
 * junction without burning their own quota.
 */
export const PROVIDERS = [
  'anthropic',
  'openai',
  'google',
  'azure',
  'openai_compatible',
  /** TypeSafe's System One models (Jev): typed decisions, structured output only. */
  'typesafe',
  /** AWS Bedrock: hosts supported models (Claude) in an AWS account. */
  'bedrock',
  'synthetic',
  /** The caller makes the call: the turn opens a `model_call` interrupt and the caller streams the answer back. */
  'caller',
] as const;
export type Provider = (typeof PROVIDERS)[number];

export interface Page<T> {
  items: T[];
  /** Opaque cursor for the next page; null when this is the last page. */
  nextCursor: string | null;
}

/** The body every 4xx and 5xx carries. `error` is the stable, matchable half. */
export interface ApiError {
  statusCode: number;
  /** A snake_case code, stable across versions. Match on this, not on `message`. */
  error: string;
  /** Prose for a human. Free to change; never parse it. */
  message: string;
}

export interface HealthStatus {
  status: 'ok';
  service: string;
  uptimeSeconds: number;
  timestamp: string;
}

// ── tenancy ───────────────────────────────────────────────────────────────

/**
 * Whether platform credit may ever be spent on this tenant's behalf.
 *
 * The distinction is money, which is why it is a tenant-level setting rather
 * than a per-request flag. `byok_only` is the strict reading — a missing or
 * broken credential is a terminal refusal, never a quiet fallback, because a
 * tenant whose key was revoked silently spending our credit is the one failure
 * mode that costs real money and produces no signal.
 */
export const KEY_MODES = ['byok_only', 'byok_preferred', 'platform'] as const;
export type KeyMode = (typeof KEY_MODES)[number];

/**
 * The header naming the tenant a request acts for: `Junction-Tenant: user-123`.
 * The tenant is the caller's own label, and the first request naming one
 * creates it.
 */
export const TENANT_HEADER = 'junction-tenant';

export interface Tenant {
  /** The label the caller sends in `Junction-Tenant`. */
  id: string;
  /** Its own, or this install's default when it has none. */
  keyMode: KeyMode;
  /** Configured by the deployment config's `tenants:`, which then owns its settings: API writes to them are refused. */
  managed: boolean;
  createdAt: string;
  disabledAt: string | null;
}

/** `PUT /v1/tenants/{id}`: creates it if need be. Left out, a setting stays as it is. */
export interface PutTenantBody {
  /** Null goes back to this install's default. */
  keyMode?: KeyMode | null;
  /** True refuses every request for the tenant; false lets them back in. */
  disabled?: boolean;
}

// ── BYOK ──────────────────────────────────────────────────────────────────

/** Which key paid for a model call. Billing turns on it. */
export const CREDENTIAL_SOURCES = ['tenant', 'platform'] as const;
export type CredentialSource = (typeof CREDENTIAL_SOURCES)[number];

/**
 * A tenant's credential, as everything except the secret itself.
 *
 * The secret lives in the vault and this row holds a pointer to it, so a dump
 * of junction's database contains nothing anyone can spend.
 */
export interface ProviderCredential {
  id: string;
  /** What a model names to use it. A credential named after its provider is the default for that provider. */
  name: string;
  provider: Provider;
  /** Overrides the provider's default endpoint — a proxy, a private region. */
  baseUrl: string | null;
  /** Azure only: the resource name the deployment lives under. */
  azureResource: string | null;
  apiVersion: string | null;
  /** Bedrock only: region, and the role or access key id. Never the secret. */
  aws: BedrockAuth | null;
  /**
   * The credential lookup its key is fetched from at call time, by name; null
   * for a key held in the vault. See `PutCredentialBody.from`.
   */
  from: string | null;
  /** When the key was last proved to work against the live provider. */
  verifiedAt: string | null;
  /** What went wrong the last time it was tried. Null when it is healthy. */
  lastError: string | null;
  rotatedAt: string | null;
  disabledAt: string | null;
  createdAt: string;
}

/**
 * `PUT /v1/credentials/{name}`. Putting again replaces the key. The name is
 * the provider unless you need two for one provider; then name each and have
 * models say which (`credential` on a model).
 */
export interface PutCredentialBody {
  /** Required unless the name is itself a provider. */
  provider?: Provider;
  /**
   * Written to the vault and never returned. Not checked against the
   * provider: a bad key fails the first model call. Required, except for
   * Bedrock, where it is a Bedrock API key, or with `aws.accessKeyId` the
   * secret access key, or absent when a role is assumed; and except with
   * `from`, which takes its place.
   */
  apiKey?: string;
  /**
   * A credential lookup the deployment config defines
   * (`platform.credentialLookups`), by name: the key is asked of it when a
   * call needs one, held in memory for as long as it says, and never stored.
   * In place of `apiKey`. A name only: a URL is the deployment's to set.
   * See `docs/credential-callback.md`.
   */
  from?: string;
  baseUrl?: string;
  azureResource?: string;
  apiVersion?: string;
  /** Extra headers sent on every call to this provider. */
  headers?: Record<string, string>;
  /** Bedrock: where and as whom. See `BedrockAuth`. */
  aws?: BedrockAuth;
}

/**
 * How a Bedrock credential authenticates, besides its region:
 *
 * - `roleArn` (and `externalId`): junction assumes this role, in the
 *   tenant's own account, so their usage is billed to them and no
 *   long-lived secret is stored. The way for a tenant.
 * - `accessKeyId` with `apiKey` as the secret access key: static keys.
 * - `apiKey` alone: a Bedrock API key.
 * - none of these: the service's own AWS identity (its task, instance or
 *   Lambda role). The platform's alone; a tenant's credential cannot.
 */
export interface BedrockAuth {
  region: string;
  roleArn?: string;
  externalId?: string;
  accessKeyId?: string;
}

/**
 * What junction POSTs to a credential lookup's endpoint when a call needs
 * the key of a credential `from` it, signed as a context plugin's request is
 * (`x-junction-signature`). `runId` and `rootRunId` are left out for a call
 * made outside a run.
 */
export interface CredentialLookupRequest {
  /** The tenant the call is for, as requests name it in `Junction-Tenant`. */
  tenantId: string;
  provider: Provider;
  /** The credential's name. */
  credential: string;
  runId?: string;
  rootRunId?: string;
}

/**
 * A credential lookup's `200`. A `404` says the tenant has no key, and the
 * call fails as for a missing credential; anything else is retried.
 */
export interface CredentialLookupAnswer {
  apiKey: string;
  /** How long junction may keep the key in memory, at most the lookup's `cacheTtlSec`. 0: ask every call. Default: `cacheTtlSec`. */
  ttlSec?: number;
  /** Whose key it is, for billing and `byok_only`. Default `tenant`. */
  payer?: 'tenant' | 'platform';
  /** Sent on the call beside the credential's own headers, over them where both have one. */
  headers?: Record<string, string>;
}

// ── models ────────────────────────────────────────────────────────────────

/**
 * What a model can do, checked before any network call.
 *
 * A capability refusal is a 422 at construction rather than a provider 400
 * three seconds later, which is the difference between an error a caller can
 * act on and one they have to decode.
 */
export interface ModelCapabilities {
  tools: boolean;
  images: boolean;
  reasoning: boolean;
  /** Whether a system prompt is honoured as its own field. */
  system: boolean;
  /**
   * Answers only with structured output: a classifier or decision model
   * rather than a chat model. A call to one must ask for an output schema
   * and offer no tools, and is refused before it is made otherwise.
   */
  structuredOnly?: boolean;
  /**
   * Follows a JSON schema when asked to. False for a model that can't (many
   * self-hosted ones): its turns are not asked for one, and the
   * `structured-output` plugin writes the structured answer instead.
   */
  structuredOutput?: boolean;
}

/**
 * A model a definition can name.
 *
 * `id` is ours and `externalModelId` is the provider's (for Azure, the
 * deployment name), and they are separate on purpose: rate-limit policies
 * reference `id`, so a provider re-dating its snapshot must not invalidate a
 * tenant's configuration.
 */
export interface LongPromptPrice {
  aboveInputTokens: number;
  inputCostPerMTok: number;
  outputCostPerMTok: number;
}

export interface ModelInfo {
  id: string;
  /** `platform` models every tenant sees; a `tenant` model is that tenant's own model deployment, and wins over a platform one of the same id. */
  owner: 'platform' | 'tenant';
  /** For a model deployment, the supported model it is; what it can do and costs are that model's. */
  deploymentOf?: string;
  provider: Provider;
  externalModelId: string;
  displayName: string;
  capabilities: ModelCapabilities;
  contextWindow: number;
  maxOutputTokens: number;
  inputCostPerMTok: number;
  outputCostPerMTok: number;
  /** Prices for a call whose prompt is longer than `aboveInputTokens`, where the provider charges more for those. */
  longPrompt?: LongPromptPrice;
  /** The credential it calls with, by name. Null: the one named after its provider. */
  credential: string | null;
  /** Older ids this install points at this model: a definition naming one runs on this. */
  aliases?: string[];
  /** Excluded from the usage ledger's money columns. */
  synthetic: boolean;
  deprecated: boolean;
}

/**
 * `PUT /v1/models/{id}`: a model deployment of a supported model under a
 * name of the tenant's own, such as its Azure deployment of `gpt-5`. What the
 * model can do, its window and its price are the supported model's; a model
 * deployment says only where it runs. The credential holds the endpoint
 * (`azureResource`, `baseUrl`) and the key.
 */
export interface PutDeploymentBody {
  /** The supported model it is: `GET /v1/models` lists them. */
  model: string;
  /** One the model can be deployed on. Default: its own provider. */
  provider?: Provider;
  /** What the provider calls it: the Azure deployment name, a pinned version. Default: the model's own name. */
  externalModelId?: string;
  /** The credential to call it with, by name. Default: the one named after the provider. */
  credential?: string;
}

// ── rate limits ───────────────────────────────────────────────────────────

/**
 * A token bucket over a pattern of resource keys.
 *
 * Patterns match with `*` as a wildcard; the most specific match wins. A
 * tenant's keys are governed by its own policies and by this install's
 * defaults for every tenant (`defaults::…`, from the deployment config); on an
 * equally specific match the tenant's own wins. Either way each tenant's key
 * has its own bucket. **No policy means no limit** — the key space is open
 * by construction, and failing closed would mean a caller denies itself
 * service by typo.
 *
 * Only the deployment config and the operator write policies. A tenant reads
 * its own and the defaults.
 */
export interface RateLimitPolicy {
  id: string;
  /** With its owner: `ten_…::llm::*::*::api-call`, `ten_…::customer:acme`, or `defaults::…` for a default. */
  pattern: string;
  layer: PolicyLayer;
  capacity: number;
  refillAmount: number;
  refillPeriodMs: number;
  /** A concurrency key: tokens come back when what holds them finishes, and nothing refills. */
  returnsOnRelease: boolean;
  /**
   * How far ahead a take may be booked a time; past it, the step queues and
   * is booked in fair order. Null: the default, 30 s for a tenant's key and
   * 2 s for a `platform::` key.
   */
  horizonMs: number | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Whose a policy is, as the deployment config's layers name them:
 * `platform` (on `platform::` keys every tenant shares), `defaults` (this
 * install's, for every tenant's own keys) or `tenant` (written for one tenant).
 */
export type PolicyLayer = 'platform' | 'defaults' | 'tenant';

/**
 * `PUT /v1/policies`, the tenant in `Junction-Tenant`: writes the tenant's
 * policy for a pattern, replacing one that is there. The pattern is under
 * the tenant: `llm::bedrock::*::input-tokens` or `github:api`, which
 * junction writes as `<tenant id>::…`.
 */
export interface PutPolicyBody {
  pattern: string;
  capacity: number;
  /** Tokens returned per period. With `refillPeriodMs`, this is the rate. 0 for a concurrency key. */
  refillAmount: number;
  refillPeriodMs: number;
  returnsOnRelease?: boolean;
  /** How far ahead a take may be booked; leave out for the default. */
  horizonMs?: number | null;
}

/** What `GET /v1/policies/resolve` answers: which policy a key actually hits. */
export interface ResolvedPolicy {
  resourceKey: string;
  /** Null when nothing matches, which means the key is unlimited. */
  policy: RateLimitPolicy | null;
  /** Tokens in the bucket right now, after a lazy refill. Null if untouched. */
  availableTokens: number | null;
}

// ── conversations ─────────────────────────────────────────────────────────

/** Read off the conversation's active run: none, running, or waiting, and on what. */
export const CONVERSATION_STATUSES = ['idle', 'running', 'waiting'] as const;
export type ConversationStatus = (typeof CONVERSATION_STATUSES)[number];

/**
 * The history agent runs read and append to. Deliberately small: it does not
 * contain its messages.
 */
export interface Conversation {
  id: string;
  /** The caller's own identifier: `useChat`'s chat id, at `/v1/vercel/chat`. */
  externalId: string | null;
  status: ConversationStatus;
  activeRunId: string | null;
  /** The model `compact` summarizes with when it is not given one. */
  defaultModelId: string | null;
  system: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface CreateConversationBody {
  externalId?: string;
  defaultModelId?: string;
  /** The system prompt. Set here rather than as a message, per the AI SDK. */
  system?: string;
  metadata?: Record<string, unknown>;
  /** Seed history. */
  messages?: UIMessage[];
}

/**
 * A conversation plus what it is waiting on.
 *
 * The outstanding ledger is on the detail view because it is the answer to the
 * question a caller that crashed mid-turn actually has: what did I promise to
 * run and never finish.
 */
export interface ConversationDetail extends Conversation {
  outstandingToolCalls: ToolCallSummary[];
  /** Messages sent to it that no run has taken yet, oldest first. */
  pendingMessages: SentMessage[];
}

/**
 * How a message sent to a conversation reaches a run. `queue`, the default:
 * after the run going, by the next run, started as that one completes.
 * `steer`: into the run going, at its next turn. `now`: the run going is
 * cancelled, and the next starts with this message and anything queued
 * before it. With nothing going, each starts a run.
 */
export type SendMode = 'queue' | 'steer' | 'now';

/** `POST /v1/conversations/{id}/messages`. */
export interface SendMessageBody {
  /** A user message. Its `id`, when given, is the one it keeps in the transcript. */
  message: Omit<UIMessage, 'id'> & { id?: string };
  mode?: SendMode;
  /** Sending again with the same key finds the first send. Defaults to the message's `id`. */
  idempotencyKey?: string;
  /** The agent to run, for a conversation nothing has run on. Otherwise the last run's definition is used. */
  agent?: Omit<AgentDefinition, 'kind'>;
  /**
   * Kept on the conversation: every run its messages start from here opts
   * into these of the deployment's plugins, in place of the definition's.
   * A run already going keeps its own. `null`: the definition's again.
   */
  plugins?: string[] | null;
}

export interface SentMessage {
  id: string;
  conversationId: string;
  /** Its place among what was sent to the conversation. */
  seq: number;
  mode: SendMode;
  message: UIMessage;
  /** Null while waiting. */
  deliveredAt: string | null;
  createdAt: string;
}

export interface SendMessageResult {
  message: SentMessage;
  /** False when the key was sent already: this is the first send, and nothing else happened. */
  created: boolean;
  /**
   * The run that will read it: the one going (`queue`, `steer`), the one
   * that follows it (`now`), or the one started for it. `queue`'s reader
   * is the next run, started as this one completes.
   */
  runId: string | null;
}

/**
 * Every token counted, split the way providers actually report them.
 *
 * The three input figures always sum back to `inputTokens`: cache reads and
 * writes are a *split* of it rather than an addition to it, and the settle
 * path caps them so the arithmetic cannot drift.
 */
export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadInputTokens: number;
  cacheWriteInputTokens: number;
}

/**
 * `POST /v1/conversations/{id}/compact`: compact now, whatever the size.
 * For a conversation whose run failed with `context_overflow`, or one a
 * caller wants smaller before it gets there.
 */
export interface CompactConversationBody {
  /** The strategy to use. Left out: the tenant's `default` policy, else the platform's. */
  compaction?: CompactionChoice;
  /** Who summarizes, when the policy names nobody. Defaults to the conversation's model. */
  model?: string;
}

export interface CompactConversationResult {
  conversationId: string;
  /** False when there was nothing to compact: no more messages than `keepRecent`. */
  compacted: boolean;
  /** The hidden marker message recording it. */
  messageId: string | null;
  compactedCount: number;
  tokensBefore: number;
  tokensAfter: number;
}

/**
 * A resource a tool declares it uses, beyond what junction derives. `key` is a
 * caller key (`namespace:value`), placed under the calling tenant.
 * `estimate` is reserved before the call and settled against the usage the
 * result reports; 0 means report-only.
 */
export interface ResourceClaimSpec {
  key: string;
  estimate?: number;
}

/** What every kind of tool has: how an orchestrator names, describes and calls it. */
export interface ToolBase {
  name: string;
  description?: string;
  /**
   * Taken before the call is handed out, held until its result, child run or
   * denial closes it, and settled against the result's `usage`.
   */
  resources?: ResourceClaimSpec[];
}

/**
 * A tool the caller runs. There is no `execute`, which is the premise of the
 * product: junction hands the call back as a `tool_call` interrupt and waits,
 * and the caller runs it wherever their code and credentials already are.
 */
export interface DirectToolDefinition extends ToolBase {
  type: 'direct';
  /** JSON Schema. Rejected as terminal if it is not valid. */
  inputSchema: Record<string, unknown>;
  /** What the caller returns. Types the output of a workflow `tool` node that calls it. */
  outputSchema?: Record<string, unknown>;
  /**
   * The tool queue its calls go to, for workers to run rather than the
   * caller. Overrides the run's `toolQueue`. See `StartRunBody.toolQueue`.
   */
  queue?: string;
}

/** A tool that is an agent: invoking it starts a child `agent` run. */
export interface AgentToolDefinition extends ToolBase {
  type: 'agent';
  /** What the caller of the tool passes. Defaults to `{ prompt: string }`. */
  inputSchema?: Record<string, unknown>;
  /**
   * The child's first user message: a `${…}` template with the tool input as
   * `input`. Defaults to the input's `prompt`, or the input as JSON.
   */
  prompt?: string;
  agent: Omit<AgentDefinition, 'kind'>;
}

/** A tool that is a workflow: invoking it starts a child `workflow` run with the input. */
export interface WorkflowToolDefinition extends ToolBase {
  type: 'workflow';
  /** Defaults to the workflow's own `input`. */
  inputSchema?: Record<string, unknown>;
  workflow: Omit<WorkflowDefinition, 'kind'>;
}

/**
 * Anything an orchestrator can invoke. A model calls one by name; a workflow
 * through a `tool` node. Agent and workflow tools run as child runs, with
 * their own orchestrator, under a `sub_run` interrupt in the caller.
 */
export type ToolDefinition = DirectToolDefinition | AgentToolDefinition | WorkflowToolDefinition;
export type ToolType = ToolDefinition['type'];

// ── tool calls ────────────────────────────────────────────────────────────

/**
 * Where a tool call is in its own lifecycle: the AI SDK's input states while
 * it is open, then how it was resolved (a `ToolOutcome`), or `cancelled` with
 * its run. The transcript's tool parts keep the SDK's own `output-*` states.
 */
export const TOOL_CALL_STATUSES = [
  'input_streaming',
  'input_available',
  'success',
  'error',
  'denied',
  'cancelled',
] as const;
export type ToolCallStatus = (typeof TOOL_CALL_STATUSES)[number];

/**
 * Whether the call is out with whoever runs it, as its interrupt's hand-out:
 * `waiting` while it is behind an approval, `ready` until it is out (a
 * retry's backoff, or waiting for a worker), then `leased`.
 */
export const TOOL_HANDOUT_STATES = ['waiting', 'ready', 'leased'] as const;
export type ToolHandoutState = (typeof TOOL_HANDOUT_STATES)[number];

export interface ToolCallSummary {
  id: string;
  runId: string;
  conversationId: string;
  /** The provider's id — what a result is posted against. */
  toolCallId: string;
  toolName: string;
  /** The model's emission order. Prompts sort on this, never on the id. */
  ordinal: number;
  input: unknown;
  status: ToolCallStatus;
  handoutState: ToolHandoutState;
  /** When a call waiting out a retry's backoff may go again. Null otherwise. */
  readyAt: string | null;
  leasedAt: string | null;
  requestedAt: string;
  completedAt: string | null;
}

/** How a caller says a tool call turned out. */
export const TOOL_OUTCOMES = ['success', 'error', 'denied'] as const;
export type ToolOutcome = (typeof TOOL_OUTCOMES)[number];

export interface ToolResultInput {
  toolCallId: string;
  outcome: ToolOutcome;
  /** For `success`. Stored verbatim and sent to the model as-is. */
  output?: unknown;
  /** For `error`. */
  errorText?: string;
  /** For `denied` — why the caller refused to run it. Shown to the model. */
  reason?: string;
  /**
   * What the call used, by the keys the tool declared in `resources`, e.g.
   * `{ "github:api": 3 }`. A declared key left out is charged its estimate;
   * an undeclared one is refused with a 422.
   */
  usage?: Record<string, number>;
  /** For `error`: run the call again after a backoff instead of reporting the error. */
  retry?: ToolRetry;
  /**
   * When a worker began the call (ISO 8601), as the SDK's workers send it.
   * Recorded with the result: it is where a tool's rate limit is seen to hold.
   */
  startedAt?: string;
}

// ── cancel ────────────────────────────────────────────────────────────────

export interface CancelConversationBody {
  reason?: string;
  /** Deletes what was sent to it and is still waiting, too. */
  drop?: boolean;
}

export interface CancelConversationResult {
  conversationId: string;
  cancelledRunId: string | null;
  cancelledToolCalls: number;
  /** Waiting messages deleted, with `drop`. */
  droppedMessages: number;
}

// ── usage ─────────────────────────────────────────────────────────────────

/**
 * `GET /v1/usage`: the tenant's model calls between `from` and `to`. A call
 * answered from the cache made no call and is not counted. Cost is in
 * millionths of the price unit, at the price when each call was made.
 */
export interface UsageSummary {
  from: string;
  to: string;
  calls: number;
  usage: TokenUsage;
  costMicros: number;
  /** Per model and per who paid, costliest first. */
  byModel: UsageByModel[];
}

export interface UsageByModel {
  modelId: string;
  provider: Provider;
  credentialSource: CredentialSource;
  calls: number;
  usage: TokenUsage;
  costMicros: number;
}

export type { UIMessage };

// ── runs: the harness ─────────────────────────────────────────────────────

/**
 * What a process is: the thing a run runs. A run is one execution of one.
 *
 * One state machine runs them all. `agent` lets a model decide the next step,
 * `workflow` takes it from a graph, and `tool` is a single caller-executed
 * tool and nothing else. They differ in who plans the next step; nothing
 * else about durability, interrupts or cancellation is per kind.
 */
export const PROCESS_KINDS = ['agent', 'workflow', 'tool'] as const;
export type ProcessKind = (typeof PROCESS_KINDS)[number];

/**
 * Names junction gives its own processes start with this. A caller's
 * definitions may not: `junction.compact` is always the compaction a caller
 * asked for, never a process of theirs.
 */
export const BUILTIN_PROCESS_PREFIX = 'junction.';

/** The process `POST /v1/conversations/{id}/compact` runs: an agent run with `compact: 'now'`. */
export const COMPACT_PROCESS_NAME = 'junction.compact';

/**
 * `waiting` is the interesting one. It means the run has written down what it
 * is waiting for — a tool result, an approval, a child run, a timer — and
 * nothing is live. A pod can die, a deploy can roll, and the run is exactly
 * where it was, because the state is in the database rather than in a
 * suspended function.
 */
export const RUN_STATUSES = [
  'queued',
  'running',
  'waiting',
  'completed',
  'failed',
  'cancelled',
] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

/** Where a run came from. Analytics and priority both read it. */
export const RUN_TRIGGERS = ['api', 'chat', 'webhook', 'cron', 'batch', 'workflow', 'system'] as const;
export type RunTrigger = (typeof RUN_TRIGGERS)[number];

/**
 * A run's priority: a whole number, higher first. For capacity it orders a
 * tenant's own runs against each other, never one tenant's against
 * another's; on a tool queue, which every tenant shares, it orders the calls
 * a worker leasing for every tenant claims across them. Bounded so
 * an index can keep a set per level, and a broker's priorities can carry it.
 */
export const RUN_PRIORITY = { min: 0, max: 9, default: 0 } as const;

export interface Run {
  id: string;
  processKind: ProcessKind;
  /**
   * The process's name: a workflow's `name`, an agent's `name`, a tool
   * process's `tool.name`. Many runs share one; `GET /v1/runs?process=` finds them.
   */
  processName: string;
  status: RunStatus;
  /** Groups runs: bulk cancel, progress over a batch, fan-in on a group. */
  groupKey: string | null;
  idempotencyKey: string | null;
  /** The run this one was spawned by, and the interrupt there it resolves. */
  parentRunId: string | null;
  parentInterruptId: string | null;
  /** The outermost run. Every interrupt below carries it, so one query finds what blocks a caller. */
  rootRunId: string;
  depth: number;
  trigger: RunTrigger;
  /** `RUN_PRIORITY`: higher goes first when its tenant's runs contend for capacity or a worker. */
  priority: number;
  /** The transcript, for `agent` runs. */
  conversationId: string | null;
  output: unknown;
  error: RunError | null;
  /** How many model turns have completed. A priority dimension: finish what is nearly done. */
  turnsCompleted: number;
  cancelRequestedAt: string | null;
  metadata: Record<string, unknown>;
  /** Where its direct tool calls go when the tool names no queue of its own. Null: the caller resolves them. */
  toolQueue: string | null;
  /** Approval overrides it is under, set while it runs. Null when none. */
  approvals: RunApprovals | null;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
}

/** Why a run or a frame failed. `kind` is the classifier's closed set. */
export interface RunError {
  kind: string;
  message: string;
  terminal: boolean;
}

/** A run with the definition it was started from. */
export interface RunDetail extends Run {
  definition: ProcessDefinition;
  input: unknown;
  /**
   * Its tenant or its run group is paused: it takes no next step until
   * resumed. `status` stays what it was; this is the tenant's or group's, not the run's.
   */
  paused: boolean;
}

/** `POST /v1/run-groups/{key}/pause`, and `POST /v1/tenants/{id}/pause`. */
export interface PauseBody {
  reason?: string;
}

export interface PauseState {
  paused: boolean;
  pausedAt: string | null;
  reason: string | null;
}

/**
 * The durable unit: one tool dispatch, one model call, one workflow node.
 *
 * Written when it starts and when it ends, keyed deterministically within the
 * run, so a resumption that recomputes the same key finds the frame instead of
 * doing the work twice. That is the whole of the "never do a mutating thing
 * twice" guarantee, and it is a unique index rather than a journal.
 */
/** `resource_wait`: parked until capacity frees up. Unlike `retry_wait`, resuming does not count as an attempt. */
export const FRAME_STATUSES = ['running', 'retry_wait', 'resource_wait', 'completed', 'failed', 'cancelled'] as const;
export type FrameStatus = (typeof FRAME_STATUSES)[number];

export interface Frame {
  id: string;
  runId: string;
  /** Order within the run, from 1. */
  seq: number;
  /** Deterministic identity within the run — `turn:3`, `turn:3:dispatch`, `node:score:#2`. */
  key: string;
  kind: string;
  status: FrameStatus;
  attempt: number;
  input: unknown;
  output: unknown;
  error: RunError | null;
  nextAttemptAt: string | null;
  startedAt: string;
  endedAt: string | null;
}

/**
 * One thing a run is waiting on. Every kind is this one shape.
 *
 * A tool the caller must run, an approval, a sub-agent, a question for a
 * human, a timer, an event from outside, a batch to settle — they used to be
 * modelled differently from each other and this is the unification: open it,
 * write it down, resolve it through one endpoint, and the run continues. The
 * harness never reads anything else to decide whether a run can move.
 */
export const INTERRUPT_KINDS = [
  'tool_call',
  'approval',
  'sub_run',
  'human_input',
  'timer',
  'event',
  'run_group',
  'resource',
  /** A model turn the caller makes itself, for a model deployed on the `caller` provider. */
  'model_call',
] as const;
export type InterruptKind = (typeof INTERRUPT_KINDS)[number];

/** What a `model_call` asks the caller to send its model: the turn, as junction would have sent it. */
export interface ModelCallRequest {
  system?: string;
  messages: UIMessage[];
  tools: { name: string; description?: string; inputSchema: Record<string, unknown> }[];
  settings?: {
    maxOutputTokens?: number;
    temperature?: number;
    topP?: number;
    providerOptions?: Record<string, Record<string, unknown>>;
  };
  /** When set, the model is asked for JSON matching this. */
  outputSchema?: Record<string, unknown>;
}

/** A `model_call` interrupt's payload. */
export interface ModelCallPayload {
  /** The id the turn asked for: the caller's key to its own model. */
  modelId: string;
  /** What the deployment says the provider calls it. */
  externalModelId: string;
  /** Null once the call has been answered: a transcript is not kept twice. */
  request: ModelCallRequest | null;
}

export interface ModelCallUsage {
  inputTokens: number;
  outputTokens: number;
  reasoningTokens?: number;
  cacheReadInputTokens?: number;
  cacheWriteInputTokens?: number;
}

/**
 * How a caller resolves a `model_call`, once it has posted the chunks. An
 * error is retried by junction's own policy when `retryable`, on a new
 * `model_call`.
 */
export type ModelCallResolution =
  | { outcome: 'success'; finishReason: 'stop' | 'length' | 'content-filter' | 'tool-calls' | 'error' | 'other'; usage: ModelCallUsage; providerModelId?: string }
  | { outcome: 'error'; errorText: string; retryable?: boolean };

/** How many chunks one `POST /v1/interrupts/{id}/chunks` takes. */
export const MODEL_CALL_CHUNKS_MAX = 500;

/**
 * `POST /v1/interrupts/{id}/chunks`: the model's answer to a `model_call` as
 * it streams, as AI SDK UI message chunks (`toUIMessageStream()`'s). Readers
 * of the run see them as they land.
 */
export interface ModelCallChunksBody {
  chunks: Record<string, unknown>[];
  /** The first chunk's place in the stream, from 1. A batch sent again is applied once. Default: after the last. */
  seq?: number;
}

export interface ModelCallChunksResult {
  /** False when the call was no longer open. */
  applied: boolean;
  /** The last chunk junction holds. */
  lastSeq: number;
}

export const INTERRUPT_STATUSES = ['open', 'resolved', 'cancelled', 'expired'] as const;
export type InterruptStatus = (typeof INTERRUPT_STATUSES)[number];

export interface Interrupt {
  id: string;
  runId: string;
  rootRunId: string;
  frameId: string | null;
  kind: InterruptKind;
  status: InterruptStatus;
  /** Deterministic within the run — `tool_call:<id>`, `approval:<id>`, `sub_run:<childId>`. */
  key: string;
  /** What is being asked. Shape depends on `kind`; see `InterruptPayload`. */
  payload: Record<string, unknown>;
  /** How it was resolved. Null while open. */
  resolution: Record<string, unknown> | null;
  /** When a timer fires, or a deadline after which the interrupt expires. */
  dueAt: string | null;
  createdAt: string;
  resolvedAt: string | null;
}

/**
 * `GET /v1/runs/{id}/events`: a run and everything under it (child agents,
 * sub-workflows, sub-agents), as server-sent events.
 *
 * It opens with a snapshot (every run, frame and open interrupt as they
 * stand, then `ready`) and continues with changes as they happen, ending
 * with `end` once the run itself finishes. Built from the stored rows, so
 * nothing is missed between a reconnect and the next change: a reconnect
 * gets a fresh snapshot, and every event is safe to apply twice.
 */
export type RunEvent =
  | { type: 'run'; run: Run }
  | { type: 'frame'; frame: FrameSummary }
  | { type: 'interrupt'; interrupt: Interrupt }
  /** Model output from a turn in progress, anywhere in the tree. `seq` orders an attempt's chunks. */
  | {
      type: 'chunk';
      runId: string;
      /** The same across the frame's attempts; `attemptId` is one attempt's. */
      frameId: string;
      attempt: number;
      attemptId: string;
      seq: number;
      chunk: Record<string, unknown>;
    }
  /** The root's approval overrides changed, or are as the snapshot found them. */
  | { type: 'approvals'; runId: string; approvals: RunApprovals | null }
  /** The snapshot is complete; what follows is change. */
  | { type: 'ready' }
  | { type: 'end'; run: Run };

/**
 * `POST /v1/vercel/chat`: runs an agent over AI SDK UI messages and answers
 * with an AI SDK UI message stream, the whole agent loop as one assistant
 * message with a step per turn.
 *
 * The AI SDK's own fields, as `DefaultChatTransport` posts them, with
 * junction's beside them as extra properties: what its `body` option, or
 * `prepareSendMessagesRequest`, merges in. Each of junction's overrides the
 * same field on `agent` for this run.
 */
export interface VercelChatBody extends JunctionChatOptions {
  // ── the AI SDK's ────────────────────────────────────────────────────────
  messages: UIMessage[];
  /** The chat id. Names a conversation, made the first time it is seen. */
  id?: string;
  /** `submit-message` or `regenerate-message`. Read, and a regenerate refused: junction does not rewrite history. */
  trigger?: string;
  messageId?: string;

  // ── junction's ──────────────────────────────────────────────────────────
  agent: Omit<AgentDefinition, 'kind'>;
}

/** What a caller may set per run alongside the AI SDK's fields. */
export interface JunctionChatOptions {
  /** Continue this conversation; wins over `id`. */
  conversationId?: string;
  /** Approvals for this run: which tool calls a person must clear first. */
  approval?: ApprovalPolicy;
  /**
   * Overrides set before the run starts: `conversation`'s is kept on the
   * conversation for the messages after; `run`'s is this message's alone.
   */
  approvals?: { conversation?: ApprovalOverride | null; run?: ApprovalOverride };
  /** The caller's own resource keys, `namespace:value`, held for the run's whole life. */
  resources?: ResourceClaimSpec[];
  compaction?: CompactionSetting;
  maxTurns?: number;
  /** The install's plugins this run opts into, by name. */
  plugins?: string[];
  /** Sent beside the transcript on every turn of this run, never stored. See `TurnContext`. */
  context?: TurnContext;
  /** Groups runs: bulk cancel, a batch's progress. */
  groupKey?: string;
  idempotencyKey?: string;
  metadata?: Record<string, unknown>;
  /** Defaults to `RUN_PRIORITY.max`: someone is waiting on the stream. */
  priority?: number;
  /**
   * When the stream ends. `waiting`, the default, ends it once the run waits
   * on something the caller resolves (a tool call, an approval), as
   * `streamText` ends at client-side tool calls: the client resolves it and
   * posts again. `end` streams through to the run's end, for a caller that
   * resolves some other way, as the SDK's tool handlers do.
   */
  until?: 'waiting' | 'end';
  /**
   * For a new message while a run is going on the conversation. `queue`,
   * the default, and `steer` answer `202` with `SendMessageResult` and no
   * stream: the run's own stream is still open, and the run that reads a
   * queued message is found at `GET {api}/{chatId}/stream`. `now` streams
   * the run that takes the cancelled one's place. See `SendMode`.
   */
  mode?: SendMode;
}

/** A frame without its input and output: what a progress view needs. */
export interface FrameSummary {
  id: string;
  runId: string;
  key: string;
  kind: string;
  status: FrameStatus;
  attempt: number;
  error: RunError | null;
}

/** How a caller resolves an interrupt. Every kind takes the same body. */
export interface ResolveInterruptBody {
  /**
   * For `approval`: `{ approved: boolean, reason? }`.
   * For `human_input`: `{ value }`, the value free-form; the node's output is `value`.
   * For `event`: `{ payload }`; the node's output is `payload`.
   * For `tool_call`: a `ToolResultInput` minus the id.
   * For `model_call`: a `ModelCallResolution`.
   */
  resolution: Record<string, unknown>;
  /** Recorded for audit. */
  resolvedBy?: string;
  /**
   * For a `tool_call`: the `ToolWork.handout` this result is for. A worker
   * whose result may have landed (the response lost) sends it again with the
   * same handout and learns it stood: `replayed`, not a second resolve.
   */
  handout?: number;
}

/** `POST /v1/interrupts/{id}/resolve`. */
export interface ResolveInterruptResult {
  interrupt: Interrupt;
  /** False when it was already closed by another resolve, or otherwise. */
  applied: boolean;
  /** This hand-out's own result, sent again: it was applied the first time. */
  replayed?: boolean;
}

/**
 * `POST /v1/interrupts/approve`: one answer for many approvals. Either `ids`,
 * the approvals a person picked, or `runId`, every approval waiting anywhere
 * under that run's root, narrowed to `tools` when given. Once: unlike a
 * run's `approvals` override, it says nothing about calls after.
 */
export interface ApproveManyBody {
  /** One to `APPROVE_MANY_MAX` approval interrupts. */
  ids?: string[];
  runId?: string;
  /** With `runId`: only approvals for these tools. */
  tools?: string[];
  approved: boolean;
  reason?: string;
  /** Recorded for audit. */
  resolvedBy?: string;
}

export const APPROVE_MANY_MAX = 500;

export interface ApproveManyResult {
  /** Each approval answered, in the order asked or found. `applied` false: already answered. */
  results: { id: string; runId: string; toolName: string; applied: boolean }[];
}

// ── process definitions ───────────────────────────────────────────────────

export interface ModelSettings {
  maxOutputTokens?: number;
  temperature?: number;
  topP?: number;
  providerOptions?: Record<string, Record<string, unknown>>;
}

/**
 * Who must say yes before a tool runs.
 *
 * `auto` runs everything. `manual` opens an `approval` interrupt for every
 * tool in `tools`, or for every tool when `tools` is omitted. The approval is
 * an interrupt like any other, so it shows up on the root run and is resolved
 * through the same endpoint as a tool result.
 */
export interface ApprovalPolicy {
  mode: 'auto' | 'manual';
  tools?: string[];
}

/**
 * Which tools ask first, changed while a run goes on: `allow` runs them
 * without asking, `require` asks before them, whatever the definition says.
 * Each is `'*'` or tool names; a name beats `'*'`. A run's override wins over
 * its conversation's, which wins over the definition's `approval`. Matched on
 * the tool's name, a sub-agent's tools included.
 */
export interface ApprovalOverride {
  allow?: '*' | string[];
  require?: '*' | string[];
}

/** The overrides a run is under: its own tree's, and its conversation's. */
export interface RunApprovals {
  run?: ApprovalOverride;
  conversation?: ApprovalOverride;
}

/** `PUT /v1/runs/{id}/approvals`: the override for the run and everything under it. */
export interface SetRunApprovalsResult {
  /** The root the override is on: the run, or the root over it. */
  rootRunId: string;
  approvals: RunApprovals | null;
  /** Approvals that were waiting and the override cleared. */
  approved: string[];
}

/** `PUT /v1/conversations/{id}/approvals`: the override for every run on the conversation. */
export interface SetConversationApprovalsResult {
  conversationId: string;
  override: ApprovalOverride | null;
  /** Approvals that were waiting, on the run active on the conversation, and the override cleared. */
  approved: string[];
}

export interface RetryPolicy {
  /** Attempts including the first. */
  maxAttempts?: number;
  initialDelayMs?: number;
  maxDelayMs?: number;
  /** Total time across attempts before giving up. */
  maxDurationMs?: number;
  /**
   * How the wait grows: `exponential` multiplies it by `multiplier` each
   * attempt, `linear` adds `initialDelayMs` each attempt, `fixed` keeps it.
   * Defaults to exponential with a multiplier of 3.
   */
  strategy?: BackoffStrategy;
  multiplier?: number;
}

export const BACKOFF_STRATEGIES = ['exponential', 'linear', 'fixed'] as const;
export type BackoffStrategy = (typeof BACKOFF_STRATEGIES)[number];

/**
 * Sent with an `error` tool result to have junction run the call again
 * rather than report the error. The call goes back through the tool's
 * resources like a new one, and the model or the workflow only sees the
 * error once attempts run out. Unset fields take the harness defaults
 * (five attempts, 10 s growing threefold, at most five minutes apart).
 */
export interface ToolRetry extends RetryPolicy {
  /** This wait instead of the strategy's, once: a `Retry-After` the caller was given upstream. */
  retryAfterMs?: number;
}

/**
 * An agent: a model that loops, each turn either answering or calling
 * tools, and the tool calls are the next steps.
 */
export interface AgentDefinition {
  kind: 'agent';
  /**
   * The process's name, which its runs carry as `processName`: lower-case
   * letters, digits, `.`, `_` and `-`, as a workflow's. `junction.` is reserved.
   */
  name: string;
  model: string;
  /**
   * The install's plugins this run opts into, by name: model fallbacks,
   * routing, structured-output delegation, the model call cache. See
   * `docs/plugins.md`.
   */
  plugins?: string[];
  /**
   * Written by junction when the run starts: each named plugin as the
   * deployment defines it. On a run a conversation message started, the
   * conversation's `plugins` in place of `plugins`, when a message set them.
   */
  resolvedPlugins?: ResolvedPlugin[];
  system?: string;
  /**
   * Direct tools become `tool_call` interrupts; agent and workflow tools
   * become child runs, whose own tool calls and approvals surface on the root.
   */
  tools?: ToolDefinition[];
  settings?: ModelSettings;
  approval?: ApprovalPolicy;
  /** Model turns before the run fails rather than loops. */
  maxTurns?: number;
  /** When set, the final answer is produced as JSON matching this schema. */
  outputSchema?: Record<string, unknown>;
  retry?: RetryPolicy;
  /** How the conversation is compacted as it grows. Left out: the tenant's `default` policy. */
  compaction?: CompactionSetting;
  /**
   * `'now'`: compact the run's conversation whatever its size, under
   * `compaction`, and complete with what that did; no model turn. The run
   * needs an existing `conversationId` and takes no input. What
   * `POST /v1/conversations/{id}/compact` starts.
   */
  compact?: 'now';
  /** The caller's own resource keys, claimed before the first turn and held until the run ends. */
  resources?: ResourceClaimSpec[];
  /**
   * Messages every turn is sent beside the transcript and never stores:
   * facts about the user, the time, a schema. Fixed for the run's life; a
   * `context` plugin fills the same thing per turn. See `TurnContext`.
   */
  context?: TurnContext;
}

/**
 * What a turn is sent beside the stored transcript, and never stored: not
 * in the conversation, not in the stream, not summarized or cleared by
 * compaction. Messages are `user` or `system`; an assistant message would
 * break tool-call pairing. Ids are replaced, so none can match a stored
 * message.
 */
export interface TurnContext {
  /** Added after the definition's system prompt, separated by a blank line. */
  system?: string;
  /** Before the newest user message of the rendered transcript; at the end when there is none. */
  before?: UIMessage[];
  /** After everything, where the model reads last. */
  after?: UIMessage[];
  /**
   * Offered to the model this turn beside the definition's tools, from a
   * `context` plugin's answer only: a skill's tools. Direct, so the caller
   * runs them; a name the definition has already is refused.
   */
  tools?: DirectToolDefinition[];
}

// ── plugins ───────────────────────────────────────────────────────────────

/**
 * What a deployment's plugins can be. A deployment defines named plugins
 * once (in its deployment config, or `JUNCTION_PLUGINS`), and a run opts
 * into them by name. Every decision a plugin makes is recorded on the frame
 * before it is acted on, so a retry or a resumed run reuses it.
 */
export const PLUGIN_KINDS = ['fallback', 'routing', 'structured-output', 'context', 'cache'] as const;
export type PluginKind = (typeof PLUGIN_KINDS)[number];

/** What moves a call to the next model. */
export const FALLBACK_TRIGGERS = ['outage', 'rate_limit', 'context_overflow'] as const;
export type FallbackTrigger = (typeof FALLBACK_TRIGGERS)[number];

/**
 * When a model fails, try the next. Models the turn could not use (no tools
 * when it offers tools, no room for the prompt, structured-only when it asks
 * for none) are skipped. A model that keeps failing across every run is
 * skipped for a while by the breaker.
 */
export interface FallbackPlugin {
  kind: 'fallback';
  /** Tried in order after the model the turn asked for. */
  models: string[];
  /** Default: `outage` and `rate_limit`. `context_overflow` moves on at once, to a model with a bigger window. */
  on?: FallbackTrigger[];
  /** Attempts on a model before an outage or a rate limit moves the call on. Default 2. */
  attemptsPerModel?: number;
  /**
   * Skip a model for `cooldownMs` once it has failed with an outage
   * `failures` times inside `windowMs`, counted across every run. Defaults
   * 5, 60 000 and 120 000; `false` turns it off.
   */
  breaker?: { failures?: number; windowMs?: number; cooldownMs?: number } | false;
}

/** Every condition given must hold. */
export interface RoutingRule {
  when: { maxPromptTokens?: number; minPromptTokens?: number; tools?: boolean; outputSchema?: boolean };
  model: string;
}

/**
 * Chooses the model for each turn, in place of the one the definition
 * names: the first rule that matches, else the classifier's pick, else the
 * definition's model.
 */
export interface RoutingPlugin {
  kind: 'routing';
  rules?: RoutingRule[];
  /**
   * Asks a model (a decision model such as `jev` suits) which of `models`
   * should answer the turn. Each is described for the classifier. With a
   * TypeSafe classifier, a pick less confident than `minConfidence` keeps
   * the definition's model.
   */
  classifier?: { model: string; question?: string; models: Record<string, string>; minConfidence?: number };
}

/**
 * Writes the structured output with `model` when the turn's model cannot
 * (`capabilities.structuredOutput` false) or did not produce valid JSON:
 * the conversation goes to `model`, and its JSON, checked against the
 * schema, is the answer.
 */
export interface StructuredOutputPlugin {
  kind: 'structured-output';
  model: string;
}

/**
 * Asks the caller's endpoint, before each turn, what the turn is sent
 * beside the transcript: a `TurnContext`, with tools. Junction POSTs a
 * `TurnContextRequest`, signed with the plugin's secret (in the deployment
 * config, never on the wire), and splices in the answer. The secret is the
 * config's; a run carries the rest.
 */
export interface ContextPlugin {
  kind: 'context';
  /** HTTPS, or `http:` on localhost and in-cluster (`.svc.cluster.local`). */
  url: string;
  /** How long the endpoint has to answer. Default 2000. */
  timeoutMs?: number;
  /**
   * `fail` (default): an endpoint that is down fails the turn as a provider
   * outage does, retried under the turn's policy. `skip`: the turn goes on
   * without the block, and its output says so.
   */
  onError?: 'fail' | 'skip';
  /**
   * Whether the endpoint's block is part of the llm-cache key. `ignore`
   * (default), as a block that changes every turn would make every call a
   * miss. Tools are always in the key; a definition's own `context` too.
   */
  cacheKey?: 'ignore' | 'include';
  /** How much of the rendered conversation the request carries. Default all of it. */
  send?: { messages?: 'all' | 'none' | { recent: number } };
}

/**
 * Lets a model call be answered from an earlier one. Two calls match when
 * everything the model would be sent is the same (model, system, the
 * messages as the model sees them, tools, settings, output schema) and so
 * is the scope, so a result is only reused by calls that may share it. A
 * result never crosses tenants, whatever the scope.
 */
export interface CachePlugin {
  kind: 'cache';
  /** How long a result may be reused. Default a day. */
  ttlSeconds?: number;
  /**
   * Run metadata keys whose values narrow who shares a result, for a caller
   * serving its own customers or users under one tenant: `["customerId"]`
   * shares only between runs started with the same `metadata.customerId`.
   * Read off the root run, so a sub-agent or workflow node shares its
   * root's scope. A run whose metadata lacks one of them is not cached.
   * Left out: shared across the tenant.
   */
  scopeFrom?: string[];
}

export type PluginSpec = FallbackPlugin | RoutingPlugin | StructuredOutputPlugin | ContextPlugin | CachePlugin;

/** What a `context` plugin's endpoint is sent, signed. */
export interface TurnContextRequest {
  tenantId: string;
  runId: string;
  rootRunId: string;
  conversationId: string | null;
  process: { kind: ProcessKind; name: string };
  /** The turn this is for. Routing and compaction ask for the same turn ahead of it. */
  turn: number;
  attempt: number;
  model: string;
  /** The definition's, so the endpoint does not repeat it. */
  system?: string;
  /** The definition's tools, by name, so the endpoint does not offer one twice. */
  tools: string[];
  /** The run's, as the caller set it when the run started. */
  metadata: Record<string, unknown>;
  /** The conversation as the model is about to see it: compactions applied, the block not yet in. Per `send.messages`. */
  messages?: UIMessage[];
}

/** A plugin as a run carries it: the install's definition under the name the run asked for. */
export type ResolvedPlugin = (Exclude<PluginSpec, CachePlugin> | ResolvedCachePlugin) & { name: string };

/** A cache plugin as a run carries it, its scope read when the run started. */
export interface ResolvedCachePlugin extends CachePlugin {
  /** Each `scopeFrom` key and the root run's value for it. `null`: one was missing, and the run neither reads nor writes the cache. */
  scope: Record<string, unknown> | null;
}

/** A plugin as the install defines it, under its name: what `GET /v1/plugins` lists. */
export type NamedPlugin = PluginSpec & { name: string };

// ── compaction ────────────────────────────────────────────────────────────

export const COMPACTION_STRATEGIES = ['summarize', 'truncate', 'clear_tool_results'] as const;
export type CompactionStrategy = (typeof COMPACTION_STRATEGIES)[number];

/**
 * How a conversation is kept inside the model's context window.
 *
 * Before a turn whose prompt would pass the trigger, everything but the
 * latest `keepRecent` messages is compacted:
 *
 * - `summarize`: a model writes a summary that stands in for them.
 * - `truncate`: they are dropped, with a note that they were.
 * - `clear_tool_results`: they stay, but their tool outputs are replaced
 *   with a placeholder; usually the bulk of a long agent transcript.
 *
 * Nothing is deleted. The stored transcript keeps every message, plus a
 * hidden marker message recording the compaction; only what the model is
 * sent changes.
 */
export interface CompactionPolicy {
  strategy: CompactionStrategy;
  /** Compact once the prompt would fill this share of the model's context window. Default 0.8. */
  contextFraction?: number;
  /** Or once it would pass this many tokens, whichever comes first. */
  maxTokens?: number;
  /** Messages kept verbatim at the end. Default 6. */
  keepRecent?: number;
  /** `summarize` only: the model that writes the summary. Default: the run's model. */
  model?: string;
  /** `summarize` only: added to the summarizer's instructions, e.g. what must survive. */
  instructions?: string;
  /** `summarize` only: the longest summary allowed. Default 2 000 tokens. */
  maxSummaryTokens?: number;
}

/**
 * A policy written out, a stored one by name, or `off`. Resolved when the
 * run starts and kept on the run, so editing a stored policy changes runs
 * started after, not runs under way. A run carries the `policy` it resolved
 * to, every default filled in.
 */
export type CompactionSetting = 'off' | CompactionChoice;

/** A policy to compact under: one written out, or a stored one by name. */
export type CompactionChoice = { kind: 'policy'; policy: CompactionPolicy } | { kind: 'named'; name: string };

/** `PUT /v1/compaction-policies/{name}`. The policy named `default` applies wherever none is given. */
export interface PutCompactionPolicyBody {
  policy: CompactionPolicy;
}

export interface StoredCompactionPolicy {
  name: string;
  policy: CompactionPolicy;
  updatedAt: string;
}

/** A caller-executed tool and nothing else: one `tool_call` interrupt. Its process name is `tool.name`. */
export interface ToolProcessDefinition {
  kind: 'tool';
  tool: DirectToolDefinition;
  approval?: ApprovalPolicy;
}

/**
 * JSON in which `{ "$expr": "<CEL>" }` is an expression and
 * `{ "$tpl": "text ${<CEL>}" }` a string template; everything else is a
 * literal. Expressions see `input`, `nodes.<id>.output`, `nodes.<id>.error`,
 * a `map`'s loop variable and `index`, and `run`. See docs/workflows.md.
 */
export type WorkflowValue =
  | null
  | boolean
  | number
  | string
  | { $expr: string }
  | { $tpl: string }
  | WorkflowValue[]
  | { [key: string]: WorkflowValue };

/** A list of nodes and what the list returns. Branch cases, `else` and `map` bodies are blocks. */
export interface WorkflowBlock {
  nodes: WorkflowNode[];
  output: WorkflowValue;
}

export interface NodePolicy {
  retry?: RetryPolicy;
  /** For a node that parks (a tool, a person, an event): fail it after this long. */
  timeoutMs?: number;
  /** `continue` records `nodes.<id>.error` and an output of null instead of failing the block. */
  onError?: 'fail' | 'continue';
  /** Claimed with the node's step; on a tool node, held with the call. See docs/metering.md. */
  resources?: ResourceClaimSpec[];
  /** A tool node only: an approval in front of the call. */
  approval?: 'manual';
}

export const WORKFLOW_NODE_TYPES = [
  'value',
  'llm',
  'tool',
  'branch',
  'map',
  'repeat',
  'guard',
  'human_input',
  'wait',
  'wait_event',
  'emit_event',
  'wait_group',
  'dedupe',
  'collect',
] as const;
export type WorkflowNodeType = (typeof WORKFLOW_NODE_TYPES)[number];

export interface WorkflowNodeBase {
  /** Unique across the whole workflow and stable across versions. */
  id: string;
  type: WorkflowNodeType;
  /** Run after these, in this block, even though nothing is read from them. */
  after?: string[];
  policy?: NodePolicy;
}

/** Evaluates a value. `outputSchema` declares its type when it cannot be inferred. */
export interface ValueNode extends WorkflowNodeBase {
  type: 'value';
  value: WorkflowValue;
  outputSchema?: Record<string, unknown>;
}

/**
 * A model, with everything a standalone agent run has: tools and the loop
 * over them, approvals, structured output, failover, retries (from
 * `policy.retry`), metering and compaction. It runs as a child agent run
 * with its own conversation, so it behaves exactly as an agent started on
 * its own would. Its output is the parsed object matching `outputSchema`
 * when one is given, else the final text.
 */
export interface LlmNode extends WorkflowNodeBase {
  type: 'llm';
  model: string;
  /** The install's plugins this node opts into. Left out: the workflow's `plugins`. */
  plugins?: string[];
  system?: WorkflowValue;
  prompt: WorkflowValue;
  outputSchema?: Record<string, unknown>;
  settings?: ModelSettings;
  tools?: ToolDefinition[];
  approval?: ApprovalPolicy;
  /** Model turns before the node fails rather than loops. */
  maxTurns?: number;
  compaction?: CompactionSetting;
  /** Sent beside the transcript on every turn of the child, never stored. See `TurnContext`. */
  context?: TurnContext;
}

/** Invokes any tool. A direct tool parks on a `tool_call`; an agent or workflow tool runs as a child. */
export interface ToolNode extends WorkflowNodeBase {
  type: 'tool';
  tool: ToolDefinition;
  args: WorkflowValue;
}

/** Runs the first case whose `when` holds, else `else`. Its output is the taken block's. */
export interface BranchNode extends WorkflowNodeBase {
  type: 'branch';
  cases: { when: WorkflowValue; block: WorkflowBlock }[];
  else?: WorkflowBlock;
}

/** Runs `block` once per item. Its output is the array of block outputs, in item order. */
export interface MapNode extends WorkflowNodeBase {
  type: 'map';
  items: WorkflowValue;
  /** The loop variable's name inside the block. */
  as: string;
  block: WorkflowBlock;
  /** Instances at once. Omit for all of them. */
  concurrency?: number;
  /** `skip` drops failed items from the output instead of failing the map. */
  onItemError?: 'fail' | 'skip';
}

/** The most iterations a `repeat` may ask for. */
export const REPEAT_MAX_ITERATIONS = 1000;
/** What a `repeat` calls the previous iteration's output when it names nothing. */
export const REPEAT_DEFAULT_AS = 'previous';

/**
 * Runs `block` again and again, one iteration after another, until `until`
 * holds after an iteration or `maxIterations` have run. Its output is the
 * last iteration's block output.
 *
 * Inside the block, `iteration` counts from 0 and the variable named by `as`
 * (default `previous`) is the iteration before's output, `initial` on the
 * first. `until` is evaluated in the block's scope, so it reads the block's
 * own nodes. The node's `policy.resources` are claimed once per iteration,
 * not once for the node.
 */
export interface RepeatNode extends WorkflowNodeBase {
  type: 'repeat';
  block: WorkflowBlock;
  until: WorkflowValue;
  /** 1 to `REPEAT_MAX_ITERATIONS`. */
  maxIterations: number;
  /** The previous iteration's output inside the block. Default `previous`. */
  as?: string;
  /** What `as` holds on the first iteration. Default null. */
  initial?: WorkflowValue;
  /** At least this long from one iteration's start to the next's: a durable wait, nothing on the limiter. */
  intervalMs?: number;
  /** Out of iterations with `until` never holding: `fail` (the default) fails the node; `return` hands on the last output. */
  onMax?: 'fail' | 'return';
}

/**
 * Ends its block early unless `when` holds. Gates every node listed after it
 * in its block. The block's output becomes `otherwise`, or the block is skipped.
 */
export interface GuardNode extends WorkflowNodeBase {
  type: 'guard';
  when: WorkflowValue;
  otherwise?: WorkflowValue;
}

/** Asks a person. The answer, matching `outputSchema`, is the node's output. */
export interface HumanInputNode extends WorkflowNodeBase {
  type: 'human_input';
  prompt: WorkflowValue;
  outputSchema?: Record<string, unknown>;
}

/** Sleeps durably, until `until`: some milliseconds after it starts, or a time. */
export interface WaitNode extends WorkflowNodeBase {
  type: 'wait';
  until: WaitUntil;
}

/** `after` milliseconds, zero or more; or `at` a time, an expression giving an ISO time. */
export type WaitUntil = { kind: 'after'; ms: number } | { kind: 'at'; time: WorkflowValue };

/** Parks until `event` arrives and `match`, an expression over `event`, holds. */
export interface WaitEventNode extends WorkflowNodeBase {
  type: 'wait_event';
  event: WorkflowValue;
  match?: string;
}

export interface EmitEventNode extends WorkflowNodeBase {
  type: 'emit_event';
  event: WorkflowValue;
  payload?: WorkflowValue;
}

/** Waits for a run group to settle. The fan-in that spans runs. */
export interface WaitGroupNode extends WorkflowNodeBase {
  type: 'wait_group';
  groupKey: WorkflowValue;
}

export const DEDUPE_WINDOWS = ['hour', 'day', 'week', 'month'] as const;
export type DedupeWindow = (typeof DEDUPE_WINDOWS)[number];

/** Lets one run per key per window through; a losing run's block is skipped, like a failed guard. */
export interface DedupeNode extends WorkflowNodeBase {
  type: 'dedupe';
  key: WorkflowValue;
  window: DedupeWindow;
  /** IANA zone the window boundaries are in. Defaults to UTC. */
  timezone?: string;
}

/** Appends `item` to a collection, which flushes its items into a run of its own workflow. */
export interface CollectNode extends WorkflowNodeBase {
  type: 'collect';
  collection: string;
  item: WorkflowValue;
}

export type WorkflowNode =
  | ValueNode
  | LlmNode
  | ToolNode
  | BranchNode
  | MapNode
  | RepeatNode
  | GuardNode
  | HumanInputNode
  | WaitNode
  | WaitEventNode
  | EmitEventNode
  | WaitGroupNode
  | DedupeNode
  | CollectNode;

/**
 * A workflow: a block with a name, an input schema and policy. Built with the
 * SDK or by hand, and sent inline: with each run, or in the collection that
 * flushes into it. There is no stored, versioned workflow to name.
 */
export interface WorkflowDefinition {
  kind: 'workflow';
  schemaVersion: 1;
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  nodes: WorkflowNode[];
  output: WorkflowValue;
  /** Types the output for a parent that calls this as a tool. */
  outputSchema?: Record<string, unknown>;
  /** Claimed before the first node and held until the run finishes: a cap on concurrent runs, say. */
  resources?: ResourceClaimSpec[];
  /** Inherited by every node, under its own `policy`. */
  defaults?: NodePolicy;
  /** Plugins every `llm` node opts into, unless it names its own. */
  plugins?: string[];
}

/** A problem with a submitted definition. `path` is a JSON Pointer into it. */
export interface DefinitionProblem {
  path: string;
  message: string;
}

/** Where a collection's items go: a count, a cron, or both, and the workflow that receives them. */
export interface CollectionDefinition {
  /**
   * Flush once this many items are waiting, taking exactly this many, oldest
   * first; a burst that leaves another full batch flushes that too.
   */
  maxItems?: number;
  /** Flush everything waiting on this schedule (five-field cron, in `timezone`). */
  cron?: string;
  timezone?: string;
  /**
   * Named CEL expressions over `items`, evaluated at the flush into the
   * input's `reduced`: `{ "total": "sum(items.map(i, i.total))" }`. One
   * that fails to evaluate is null rather than holding the flush up.
   */
  reduce?: Record<string, string>;
  /** Started with a `CollectionFlush` as its input. */
  workflow: WorkflowDefinition;
}

export type CollectionFlushReason = 'count' | 'time' | 'manual';

/** What a flush starts the collection's workflow with. */
export interface CollectionFlush {
  collection: string;
  /** In the order they were appended. */
  items: unknown[];
  count: number;
  /** Present when the collection has `reduce`. */
  reduced?: Record<string, unknown>;
  window: {
    /** When the oldest item was appended; null for an empty manual flush. */
    from: string | null;
    to: string;
    flushedAt: string;
    reason: CollectionFlushReason;
  };
}

/** What a run runs, sent with every start. `kind` is its `ProcessKind`. */
export type ProcessDefinition = AgentDefinition | ToolProcessDefinition | WorkflowDefinition;

export interface StartRunBody {
  /** What to run. Junction keeps no definitions of its own: every run brings its own. */
  definition: ProcessDefinition;
  /**
   * For `agent`: messages to append (or `{ prompt }`). For `workflow`: the
   * workflow's input. For `tool`: the tool input.
   */
  input?: unknown;
  /** Reuse a transcript. `agent` only. */
  conversationId?: string;
  groupKey?: string;
  /**
   * Starting again with the same key and the same request returns the first
   * run (200, `Idempotent-Replayed: true`); with a different request, 409.
   * Or send it as the `Idempotency-Key` header. One tenant's, kept for as
   * long as the run is.
   */
  idempotencyKey?: string;
  trigger?: RunTrigger;
  /** `RUN_PRIORITY`, default 0. Child runs inherit it. */
  priority?: number;
  metadata?: Record<string, unknown>;
  /**
   * Where this run's direct tool calls go: a tool queue, a name the caller
   * picks and every tenant's runs naming it share, served by workers
   * (`POST /v1/tool-calls/lease`,
   * or however the deployment delivers them). Child runs inherit it, and a
   * tool's own `queue` overrides it. Without either, the caller resolves the
   * call, as `runs.follow` does.
   */
  toolQueue?: string;
}

/** Most runs one `POST /v1/runs/batch` starts. */
export const START_BATCH_MAX = 500;

/**
 * `POST /v1/runs/batch`: many runs of one definition, as `StartRunBody` each,
 * the definition sent once. What the runs share is at the top; each has its
 * own `input`, `idempotencyKey` and, if it wants one apart, `metadata`.
 */
export interface StartRunsBody extends Omit<StartRunBody, 'input' | 'idempotencyKey' | 'conversationId'> {
  /** One to `START_BATCH_MAX`. */
  runs: { input?: unknown; idempotencyKey?: string; metadata?: Record<string, unknown> }[];
}

/**
 * The runs in the order asked for, each `created` or, for a key already
 * used for the same request, the run it started. A key used for a different
 * request is a 409 for the call, after the others are started: sending it
 * again with the same keys starts none of them twice.
 */
export interface StartRunsResult {
  runs: { run: Run; created: boolean }[];
}

/** A tool call handed to a worker: the `tool_call` interrupt, and how long the worker has it for. */
export interface ToolWork {
  interrupt: Interrupt;
  /** Whose call it is: sent back with the result and the renewals by a worker that resolves for every tenant. */
  tenantId: string;
  queue: string;
  /** Which hand-out this is, from 1: it goes up each time a lease lapses and the call goes out again. */
  handout: number;
  /** Renew before then (`POST /v1/tool-calls/{interruptId}/renew`) or the call goes to another worker. */
  leaseUntil: string;
}

/** What a push adapter delivers (a Lambda invoke's event): one tenant's calls on one queue. */
export interface ToolWorkBatch {
  kind: 'junction.tool_calls';
  tenantId: string;
  queue: string;
  calls: ToolWork[];
}

/**
 * `POST /v1/tool-calls/lease`: up to `max` calls waiting on any of `queues`,
 * by run priority and oldest first among equals unless `order` says
 * otherwise, leased for `leaseMs`. Without `Junction-Tenant`, every tenant's calls on
 * them, each `ToolWork` naming its tenant; with it, that tenant's alone.
 */
export interface LeaseToolCallsBody {
  /** One to 20 queue names. */
  queues: string[];
  /**
   * Which calls go first. `priority`, the default: the highest run priority
   * on any of the queues, oldest first among equals. `listed`: the first
   * queue named while it has calls, then the next, each by priority.
   */
  order?: 'priority' | 'listed';
  /** Only calls to these tools. All of the queue's calls when absent. */
  tools?: string[];
  /** Default 10, at most 100. */
  max?: number;
  /** Default 60 000. */
  leaseMs?: number;
  /** How long to wait for a call when none is waiting. Default 20 000, at most 30 000; 0 returns at once. */
  waitMs?: number;
}

export interface LeaseToolCallsResult {
  calls: ToolWork[];
}

/** `POST /v1/tool-calls/{interruptId}/renew`. */
export interface RenewToolCallBody {
  /** Default 60 000. */
  leaseMs?: number;
}

export interface RenewToolCallResult {
  /** False when the call is no longer this worker's to resolve: resolved, cancelled, or handed out again. */
  held: boolean;
  leaseUntil: string | null;
}

export interface CancelRunBody {
  reason?: string;
}

export interface ReplayRunBody {
  /** Keep frames up to and including this `seq`; re-run from the next. */
  fromSeq: number;
  /** Change the definition for the replayed part. Same kind required. */
  definition?: ProcessDefinition;
}

export interface RunGroupSummary {
  groupKey: string;
  /** `open` while a caller may still add runs; `closed` once they say so. */
  status: 'open' | 'closed';
  /** The group or its tenant is paused. */
  paused: boolean;
  total: number;
  completed: number;
  failed: number;
  cancelled: number;
  active: number;
  /** Closed and nothing active. The fan-in condition. */
  settled: boolean;
}

export interface EmitEventBody {
  event: string;
  payload?: Record<string, unknown>;
  /** Only deliver to runs under this root. Omit for the whole tenant. */
  rootRunId?: string;
}

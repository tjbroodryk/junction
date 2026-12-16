import { sql } from 'drizzle-orm';
import {
  bigserial,
  boolean,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { tenant } from '../../../tenancy/infrastructure/postgres/schema.js';
import { conversation } from '../../../conversations/infrastructure/postgres/schema.js';

/**
 * A run: one execution of a process.
 *
 * The row is the checkpoint. Together with `frame` and `interrupt` it holds
 * everything needed to pick a run up on any pod: nothing about where a run is
 * lives in a suspended function. The lease columns are the lock that makes
 * "one pod moves a run at a time" true with nothing held in memory — a row
 * survives the pod that leased it, and an expired lease can be acquired.
 */
export const run = pgTable(
  'run',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenant.id, { onDelete: 'cascade' }),
    /** `ProcessKind`: agent, workflow or tool. */
    processKind: text('process_kind').notNull(),
    /** The process's name, shared by all its runs. Not unique: there is no process table. */
    processName: text('process_name').notNull(),
    status: text('status').notNull().default('queued'),
    groupKey: text('group_key'),
    /** What it was started under. Not unique here: `run_idempotency` is what holds a key to one run. */
    idempotencyKey: text('idempotency_key'),
    /** sha256 of the start request the key was first used for. */
    idempotencyHash: text('idempotency_hash'),
    parentRunId: text('parent_run_id'),
    parentInterruptId: text('parent_interrupt_id'),
    rootRunId: text('root_run_id').notNull(),
    depth: integer('depth').notNull().default(0),
    trigger: text('trigger').notNull().default('api'),
    /** `RUN_PRIORITY`: higher first, within its tenant. */
    priority: smallint('priority').notNull().default(0),
    /** The `run_definition` it runs. Not a foreign key: every insert would lock the shared row. */
    definitionHash: text('definition_hash').notNull(),
    input: jsonb('input'),
    output: jsonb('output'),
    error: jsonb('error'),
    conversationId: text('conversation_id'),
    turnsCompleted: integer('turns_completed').notNull().default(0),
    cancelRequestedAt: timestamp('cancel_requested_at', { withTimezone: true }),
    cancelReason: text('cancel_reason'),
    /** The pod holding the lease. */
    leasedBy: text('leased_by'),
    leaseUntil: timestamp('lease_until', { withTimezone: true }),
    wakeRequested: boolean('wake_requested').notNull().default(false),
    nextWakeAt: timestamp('next_wake_at', { withTimezone: true }),
    metadata: jsonb('metadata').notNull().default(sql`'{}'::jsonb`),
    toolQueue: text('tool_queue'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`now()`),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().default(sql`now()`),
    startedAt: timestamp('started_at', { withTimezone: true }),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    /** On a root: its first grant on any key. The drain's deep-before-wide order reads it. */
    firstGrantedAt: timestamp('first_granted_at', { withTimezone: true }),
    /** The last `frame.seq` handed out. Bumped under the row lock, so concurrent opens never share one. */
    frameSeq: integer('frame_seq').notNull().default(0),
    /** `RunApprovals`: the overrides it is under. Null for nearly every run; written only when someone sets one. */
    approvals: jsonb('approvals'),
    /**
     * Messages sent to its conversation, by seq, that its turns take: up to
     * the last `steer` sent while it went, or what was waiting when it
     * started. Its delivered ones are its `deliver` frames' outputs.
     *
     * This and the two below are written only by sends, and unindexed, so
     * the updates every run makes stay HOT.
     */
    inboxSeq: integer('inbox_seq').notNull().default(0),
    /** The last message queued behind it. Above 0, its end starts the conversation's next run. */
    queuedSeq: integer('queued_seq').notNull().default(0),
    /** Set by a `now` message: the run that follows it, started under this id once it ends. */
    followUpRunId: text('follow_up_run_id'),
  },
  (table) => [
    // Runs by key: a group's runs, its active ones, and settling it (roots
    // only, a filter on what this finds). One index for all three: each
    // index on `run` is a lock every statement on it takes, and a write.
    // `created_at` last: a stale group is one with no run started lately,
    // found by a skip scan over the statuses.
    index('run_tenant_key_status')
      .on(table.tenantId, table.groupKey, table.status, table.createdAt)
      .where(sql`${table.groupKey} IS NOT NULL`),
    index('run_parent')
      .on(table.parentRunId)
      .where(sql`${table.parentRunId} IS NOT NULL`),
    index('run_active_wake')
      .on(table.nextWakeAt)
      .where(sql`${table.status} IN ('queued','running','waiting')`),
    index('run_conversation')
      .on(table.conversationId)
      .where(sql`${table.conversationId} IS NOT NULL`),
    index('run_tenant_created').on(table.tenantId, table.createdAt),
    // `GET /v1/runs?process=`: one process's runs, newest first.
    index('run_tenant_process_created').on(table.tenantId, table.processName, table.createdAt),
    index('run_leased_by')
      .on(table.leasedBy)
      .where(sql`${table.leasedBy} IS NOT NULL`),
  ],
);

/** A tenant's idempotency keys and the run each started. Kept forever: a key must never start a second run. */
export const runIdempotency = pgTable(
  'run_idempotency',
  {
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenant.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    runId: text('run_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`now()`),
  },
  (table) => [primaryKey({ columns: [table.tenantId, table.key] })],
);

/**
 * The durable unit of work, keyed deterministically within its run.
 *
 * `frame_run_key` is the whole "never twice" guarantee: a resumption that
 * recomputes the same key finds the frame it already wrote, in whatever state
 * it reached. It is a unique index and not a journal, which is what makes the
 * harness independent of any one durable-execution product.
 */
/**
 * Keyed by `(run_id, id)`, not `id` alone: the same rows, since a frame id
 * carries its run, and a key an operator can partition the table by run
 * under (`docs/partitioning.md`), which Postgres allows only when every
 * unique key includes the partition key. `interrupt` and `frame_event` are
 * keyed the same way.
 */
export const frame = pgTable(
  'frame',
  {
    id: text('id').notNull(),
    runId: text('run_id')
      .notNull()
      .references(() => run.id, { onDelete: 'cascade' }),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenant.id, { onDelete: 'cascade' }),
    seq: integer('seq').notNull(),
    key: text('key').notNull(),
    kind: text('kind').notNull(),
    status: text('status').notNull().default('running'),
    attempt: integer('attempt').notNull().default(1),
    input: jsonb('input'),
    output: jsonb('output'),
    error: jsonb('error'),
    checkpoint: jsonb('checkpoint'),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }),
    leaseUntil: timestamp('lease_until', { withTimezone: true }),
    /** The pod running this attempt. With `attempt`, the fence on every write it makes. */
    leasedBy: text('leased_by'),
    /** The last `frame_event.seq` handed out, as `run.frame_seq` is for frames. */
    eventSeq: integer('event_seq').notNull().default(0),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().default(sql`now()`),
    endedAt: timestamp('ended_at', { withTimezone: true }),
  },
  (table) => [
    primaryKey({ name: 'frame_pkey', columns: [table.runId, table.id] }),
    uniqueIndex('frame_run_key').on(table.runId, table.key),
    index('frame_running_leased_by')
      .on(table.leasedBy)
      .where(sql`${table.status} = 'running'`),
    uniqueIndex('frame_run_seq').on(table.runId, table.seq),
    index('frame_running_lease')
      .on(table.leaseUntil)
      .where(sql`${table.status} = 'running'`),
    // `heldReservations`: which run's admission still holds a reservation the sweeper found lapsed.
    index('frame_admit_reservation')
      .on(sql`(${table.output} ->> 'id')`)
      .where(sql`${table.key} = 'run:admit'`),
  ],
);

export const frameEvent = pgTable(
  'frame_event',
  {
    /** The frame's run, so the event is keyed and can be partitioned as its frame is. */
    runId: text('run_id').notNull(),
    frameId: text('frame_id').notNull(),
    seq: integer('seq').notNull(),
    type: text('type').notNull(),
    payload: jsonb('payload'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`now()`),
  },
  (table) => [
    primaryKey({ name: 'frame_event_pkey', columns: [table.runId, table.frameId, table.seq] }),
    foreignKey({ name: 'frame_event_frame_fk', columns: [table.runId, table.frameId], foreignColumns: [frame.runId, frame.id] }).onDelete('cascade'),
  ],
);

/**
 * One thing a run is waiting on. Every kind, one shape.
 *
 * `root_run_id` is what makes propagation a query rather than a mechanism: an
 * approval three sub-agents deep is already indexed under the run a person is
 * looking at.
 */
export const interrupt = pgTable(
  'interrupt',
  {
    id: text('id').notNull(),
    runId: text('run_id')
      .notNull()
      .references(() => run.id, { onDelete: 'cascade' }),
    rootRunId: text('root_run_id').notNull(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenant.id, { onDelete: 'cascade' }),
    frameId: text('frame_id'),
    kind: text('kind').notNull(),
    status: text('status').notNull().default('open'),
    key: text('key').notNull(),
    payload: jsonb('payload').notNull().default(sql`'{}'::jsonb`),
    /** `InterruptHold`: the reservation it holds, its share of the claims, and whether it alone holds it. */
    reservationId: text('reservation_id'),
    heldClaims: jsonb('held_claims'),
    soleHolder: boolean('sole_holder').notNull().default(false),
    /** `SettledHold[]`: earlier attempts' holds, not yet settled. Null until a retry. */
    settledHolds: jsonb('settled_holds'),
    resolution: jsonb('resolution'),
    resolvedBy: text('resolved_by'),
    /** `ToolWork.handout` of the result that closed it, when given. */
    resolvedHandout: integer('resolved_handout'),
    dueAt: timestamp('due_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`now()`),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    /**
     * A tool call on a queue, where it is in being handed out: `waiting` on
     * an approval, `ready` for a worker to lease (or a push adapter to send),
     * `leased` to one until `handout_lease_until`, after which the sweep hands
     * it out again. `ToolHandoutState`. Null for an interrupt not on a queue,
     * or waiting out a retry's backoff. On the interrupt, not a row of its
     * own, so closing the call ends it in the same write and nothing is left
     * to delete.
     */
    handoutState: text('handout_state'),
    handoutQueue: text('handout_queue'),
    /** Its run's, copied when offered: leases take the highest first. */
    handoutPriority: smallint('handout_priority').notNull().default(0),
    /** Its place in the queue: when it was offered, or the time a deferred call was paced to. */
    handoutReadyAt: timestamp('handout_ready_at', { withTimezone: true }),
    /**
     * A deferred call is not handed out before this, on the pod's clock as the
     * pace times are. Null for any other: `handout_ready_at` is the database's
     * clock, and a lease comparing it to its own would miss a call offered a
     * moment ago (a microsecond-precise time past a millisecond one, or clocks
     * apart).
     */
    handoutNotBefore: timestamp('handout_not_before', { withTimezone: true }),
    handoutLeaseUntil: timestamp('handout_lease_until', { withTimezone: true }),
    /** Times it has been handed out. */
    handouts: integer('handouts').notNull().default(0),
  },
  (table) => [
    // `(run_id, id)`, as `frame`'s is and for the same reason.
    primaryKey({ name: 'interrupt_pkey', columns: [table.runId, table.id] }),
    uniqueIndex('interrupt_run_key').on(table.runId, table.key),
    index('interrupt_root_open')
      .on(table.rootRunId)
      .where(sql`${table.status} = 'open'`),
    index('interrupt_due')
      .on(table.dueAt)
      .where(sql`${table.status} = 'open' AND ${table.dueAt} IS NOT NULL`),
    // `heldReservations`: the open interrupts holding a reservation. Those
    // holding none, most of them, are not in it.
    index('interrupt_open_reservation')
      .on(table.reservationId)
      .where(sql`${table.status} = 'open' AND ${table.reservationId} IS NOT NULL`),
    // Leases: a queue is the install's, every tenant's calls on it; the
    // deployment's workers lease across tenants, a lease naming one filters within it.
    index('interrupt_handout_ready')
      .on(table.handoutQueue, table.handoutPriority.desc(), table.handoutReadyAt)
      .where(sql`${table.status} = 'open' AND ${table.handoutState} = 'ready'`),
    // The sweep's leased calls, read whole for lapsed leases. Not on
    // `handout_lease_until`, so a renewal changes no indexed column and is written in place.
    index('interrupt_handout_leased')
      .on(table.handoutQueue)
      .where(sql`${table.status} = 'open' AND ${table.handoutState} = 'leased'`),
    // `deliverEvent` and `groupSettled`: the open waits of a tenant on one event or group.
    index('interrupt_event')
      .on(table.tenantId, sql`(${table.payload} ->> 'event')`)
      .where(sql`${table.status} = 'open' AND ${table.kind} = 'event'`),
    index('interrupt_group')
      .on(table.tenantId, sql`(${table.payload} ->> 'groupKey')`)
      .where(sql`${table.status} = 'open' AND ${table.kind} = 'run_group'`),
    // The drain's window: a key's parked steps, by tenant and age.
    index('interrupt_resource_waiting_tenant')
      .on(sql`(${table.payload} ->> 'resourceKey')`, table.tenantId, table.createdAt)
      .where(sql`${table.kind} = 'resource' AND ${table.status} = 'open'`),
  ],
);

/**
 * Definitions by the hash of their content, written once: a million runs of
 * one workflow share a row instead of carrying a copy each.
 */
export const runDefinition = pgTable('run_definition', {
  hash: text('hash').primaryKey(),
  definition: jsonb('definition').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`now()`),
});

/**
 * Messages sent to a conversation that a run has not taken yet, and those it
 * took, until the conversation goes. Written by sends and deliveries only:
 * nothing a run does on every step reads it.
 *
 * `seq` is the conversation's `inbox_seq` as the send took it, under that
 * row's lock, so it orders sends. A `deliver` frame claims rows before it
 * appends them to the transcript, so a delete racing it loses cleanly, and
 * `delivered_frame_id` lets the frame's retry find what it claimed.
 */
export const conversationInbox = pgTable(
  'conversation_inbox',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenant.id, { onDelete: 'cascade' }),
    conversationId: text('conversation_id')
      .notNull()
      .references(() => conversation.id, { onDelete: 'cascade' }),
    seq: integer('seq').notNull(),
    /** `queue` | `steer` | `now`. */
    mode: text('mode').notNull(),
    /** The sender's idempotency key, or the message's own id: sending it again finds the first. */
    key: text('key').notNull(),
    /** The `UIMessage` it becomes, under its own id. */
    message: jsonb('message').notNull(),
    /** Null for a caller; the sending run otherwise. */
    fromRunId: text('from_run_id'),
    deliveredAt: timestamp('delivered_at', { withTimezone: true }),
    deliveredFrameId: text('delivered_frame_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`now()`),
  },
  (table) => [
    uniqueIndex('conversation_inbox_key').on(table.conversationId, table.key),
    index('conversation_inbox_pending')
      .on(table.conversationId, table.seq)
      .where(sql`${table.deliveredAt} IS NULL`),
  ],
);

export const runGroup = pgTable(
  'run_group',
  {
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenant.id, { onDelete: 'cascade' }),
    groupKey: text('group_key').notNull(),
    status: text('status').notNull().default('open'),
    /** The last explicit touch. A run started under the key counts too, read from `run.created_at`. */
    touchedAt: timestamp('touched_at', { withTimezone: true }).notNull().default(sql`now()`),
    closedAt: timestamp('closed_at', { withTimezone: true }),
    settledAt: timestamp('settled_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`now()`),
  },
  (table) => [primaryKey({ columns: [table.tenantId, table.groupKey] })],
);

/**
 * What is paused: a whole tenant (`group_key` null) or one run group. Kept on
 * the target, not stamped on runs, so a run started into a paused target is
 * paused from its first advance and resuming is one delete.
 */
export const runPause = pgTable(
  'run_pause',
  {
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenant.id, { onDelete: 'cascade' }),
    groupKey: text('group_key'),
    reason: text('reason'),
    pausedAt: timestamp('paused_at', { withTimezone: true }).notNull().default(sql`now()`),
  },
  (table) => [unique('run_pause_target').on(table.tenantId, table.groupKey).nullsNotDistinct()],
);

/** A tenant's named compaction policies. */
export const compactionPolicy = pgTable(
  'compaction_policy',
  {
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenant.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    policy: jsonb('policy').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().default(sql`now()`),
  },
  (table) => [primaryKey({ columns: [table.tenantId, table.name] })],
);

/** `dedupe` node keys: one run per key per window, by workflow name and node. */
export const workflowDedupe = pgTable(
  'workflow_dedupe',
  {
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenant.id, { onDelete: 'cascade' }),
    workflowName: text('workflow_name').notNull(),
    nodeId: text('node_id').notNull(),
    key: text('key').notNull(),
    window: text('window').notNull(),
    runId: text('run_id').notNull(),
    claimedAt: timestamp('claimed_at', { withTimezone: true }).notNull().default(sql`now()`),
  },
  (table) => [primaryKey({ columns: [table.tenantId, table.workflowName, table.nodeId, table.key, table.window] })],
);

/** A collection and when its cron next comes due. */
export const collection = pgTable(
  'collection',
  {
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenant.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    definition: jsonb('definition').notNull(),
    nextFlushAt: timestamp('next_flush_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`now()`),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().default(sql`now()`),
  },
  (table) => [primaryKey({ columns: [table.tenantId, table.name] }), index('collection_due').on(table.nextFlushAt)],
);

/** One appended item; `flush_id` is set when a flush claims it. */
export const collectionItem = pgTable(
  'collection_item',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    tenantId: text('tenant_id').notNull(),
    collection: text('collection').notNull(),
    item: jsonb('item').notNull(),
    runId: text('run_id').notNull(),
    nodePath: text('node_path').notNull(),
    flushId: text('flush_id'),
    flushedAt: timestamp('flushed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`now()`),
  },
  (table) => [
    uniqueIndex('collection_item_once').on(table.tenantId, table.collection, table.runId, table.nodePath),
    index('collection_item_pending')
      .on(table.tenantId, table.collection, table.id)
      .where(sql`${table.flushId} IS NULL`),
  ],
);

/** The opt-in model call cache: a cached turn per key, the caller's scope part of the key. */
export const llmCache = pgTable(
  'llm_cache',
  {
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenant.id, { onDelete: 'cascade' }),
    cacheKey: text('cache_key').notNull(),
    turn: jsonb('turn').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`now()`),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull().default(sql`now()`),
  },
  (table) => [primaryKey({ columns: [table.tenantId, table.cacheKey] }), index('llm_cache_expiry').on(table.expiresAt)],
);

export type FrameEventRow = typeof frameEvent.$inferSelect;

export type RunRow = typeof run.$inferSelect;
export type FrameRow = typeof frame.$inferSelect;
export type InterruptRow = typeof interrupt.$inferSelect;
export type RunGroupRow = typeof runGroup.$inferSelect;
export type RunPauseRow = typeof runPause.$inferSelect;

/** One row per key that has had a waiter: the drain's lease and the fair-queuing virtual time. */
export const resourceQueue = pgTable(
  'resource_queue',
  {
    resourceKey: text('resource_key').primaryKey(),
    virtualTime: doublePrecision('virtual_time').notNull().default(0),
    nextDrainAt: timestamp('next_drain_at', { withTimezone: true }),
    leasedBy: text('leased_by'),
    leaseUntil: timestamp('lease_until', { withTimezone: true }),
    drainRequested: boolean('drain_requested').notNull().default(false),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().default(sql`now()`),
  },
  (table) => [
    index('resource_queue_due')
      .on(table.nextDrainAt)
      .where(sql`${table.nextDrainAt} IS NOT NULL`),
  ],
);

/** A tenant's finish tag and weight on one key. */
export const resourceShare = pgTable(
  'resource_share',
  {
    resourceKey: text('resource_key')
      .notNull()
      .references(() => resourceQueue.resourceKey, { onDelete: 'cascade' }),
    tenantId: text('tenant_id').notNull(),
    finishTag: doublePrecision('finish_tag').notNull().default(0),
    weight: doublePrecision('weight').notNull().default(1),
  },
  (table) => [primaryKey({ columns: [table.resourceKey, table.tenantId] })],
);

/** The push scheduler's outbox of wakes. */
export const scheduledWake = pgTable(
  'scheduled_wake',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    kind: text('kind').notNull(),
    target: text('target').notNull(),
    dueAt: timestamp('due_at', { withTimezone: true }).notNull(),
    dedupeKey: text('dedupe_key'),
    leaseUntil: timestamp('lease_until', { withTimezone: true }),
    attempts: integer('attempts').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`now()`),
  },
  (table) => [
    uniqueIndex('scheduled_wake_dedupe').on(table.dedupeKey).where(sql`${table.dedupeKey} IS NOT NULL`),
    index('scheduled_wake_due').on(table.dueAt),
    index('scheduled_wake_target').on(table.kind, table.target),
  ],
);

/** Which pod sweeps, for how long. */
export const sweepLease = pgTable('sweep_lease', {
  name: text('name').primaryKey(),
  leasedBy: text('leased_by').notNull(),
  leaseUntil: timestamp('lease_until', { withTimezone: true }).notNull(),
});

/** Delayed wakes already scheduled, by dedupe key. */
export const wakeDedupe = pgTable(
  'wake_dedupe',
  {
    key: text('key').primaryKey(),
    dueAt: timestamp('due_at', { withTimezone: true }).notNull(),
  },
  (table) => [index('wake_dedupe_due').on(table.dueAt)],
);

/** Runs followed from each pod. UNLOGGED (set in SQL; drizzle has no word for it): presence, not data. */
export const runWatcher = pgTable(
  'run_watcher',
  {
    runId: text('run_id').notNull(),
    podId: text('pod_id').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.runId, table.podId] }), index('run_watcher_expires').on(table.expiresAt)],
);

/**
 * The pods running the harness, and how each proves it is alive: `liveness`
 * names the adapter and `meta` is what it needs to check, such as a Postgres
 * advisory lock key. A row whose pod has gone is reaped and deleted by
 * whichever pod notices.
 */
export const pod = pgTable('pod', {
  id: text('id').primaryKey(),
  liveness: text('liveness').notNull(),
  meta: jsonb('meta').notNull().default(sql`'{}'::jsonb`),
  registeredAt: timestamp('registered_at', { withTimezone: true }).notNull().default(sql`now()`),
});

/**
 * The heartbeat liveness's rows: a pod is alive while its row holds its
 * token and was beaten within the TTL. A null token is a pod being reaped.
 * See `PostgresHeartbeatLiveness`.
 */
export const podHeartbeat = pgTable('pod_heartbeat', {
  podId: text('pod_id').primaryKey(),
  token: text('token'),
  beatAt: timestamp('beat_at', { withTimezone: true }).notNull().default(sql`now()`),
});

/**
 * The AI SDK UI-message-stream chunks a model call produced, one row per
 * frame attempt.
 *
 * This is what SSE replays, and the reason a reconnect is *exact* rather than
 * approximate: `Last-Event-ID` is `(attempt_id, seq)`, so a reader that dropped
 * at chunk 214 asks for everything after 214 and gets it, once.
 *
 * `chunks` is `[{ seq, chunk }]` in seq order, appended in place. The attempt
 * id comes from a model call frame's checkpoint, so a retry writes a fresh
 * row rather than rewinding this one. One row rather than one per chunk, on
 * purpose: an append rewrites the whole value and a read detoasts all of it,
 * so cost grows with the square of an attempt's length, but that length is
 * bounded by the model's output ceiling and the table stays at one row per
 * model call.
 */
export const streamLog = pgTable(
  'stream_log',
  {
    attemptId: text('attempt_id').primaryKey(),
    /** The run the attempt belongs to; retention keeps the log of a run still going. */
    runId: text('run_id'),
    chunks: jsonb('chunks').notNull().default(sql`'[]'::jsonb`),
    /** The highest seq in `chunks`; an append only adds chunks above it. */
    lastSeq: integer('last_seq').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`now()`),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().default(sql`now()`),
  },
  // For retention's prune, oldest first.
  (table) => [index('stream_log_updated').on(table.updatedAt)],
);

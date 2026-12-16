# Archival

A plan, not built. A version of it ran as "cold storage" and was removed on
2026-10-19 (commit `568231e`): on the two-million load test one pod froze
about 10 trees a second against 190 runs a second finishing, and the deletes
landed on a Postgres already at every core. Kept as the design should the
numbers change. Conversations and finished run trees nobody has
touched for `ARCHIVE_AFTER` move to a bucket, and come back into Postgres the
first time anything touches them. Nothing above the storage adapters knows
which side of that line a unit is on: the only visible difference is one
bucket fetch on the first touch.

## What moves

| Unit | Stays in Postgres | Goes to the bucket |
|---|---|---|
| Conversation | the `conversation` row | its `message` rows |
| Root run tree | every `run` row in the tree | the tree's `frame`, `frame_event` and `interrupt` rows |

The parent rows stay so that everything that finds or lists things keeps
working without a restore: lookups by external id, idempotency keys,
`group_key` groups, `listRuns`, `listRunsForConversation`. Only reading what is
*inside* a unit brings it back.

`run.definition` and `run.input` may move too. Run lists don't return them
(only the run detail does), but whether they're worth moving depends on how
much of `run` they are; measure before deciding.

`stream_log` isn't archived. Retention already drops a finished run's chunks
after `JUNCTION_STREAM_RETENTION_MS`, and `AttemptChunks` rebuilds them from the
transcript, so `ARCHIVE_AFTER` only has to be longer than that.

## Why it can live in the adapters

Messages are only read and written by `ConversationRepository` and
`PostgresTranscriptStore`, behind `TranscriptStore`. Runs, frames and
interrupts go through `HarnessStore`. The other SQL that joins `run`, `frame`
or `interrupt` (`postgres-resource-queue-store.ts`, `postgres-tool-hand-out-store.ts`,
`rate-limit-store.sql.ts`) only looks at live runs, and a live run is never cold.

## Schema

On `conversation`, and on `run` where it's a root:

- `storage`: `hot` | `cold`
- `archive_ref` (jsonb): the object key, the `version` it was taken at, its
  format version, byte count and checksum
- `touched_at`: what eligibility reads. `conversation.updated_at` may do.

A run tree needs something to compare against at the swap, as
`conversation.version` does for a conversation: a `version` on the root, or
the tree's `max(updated_at)`.

## The guard

The one way this goes wrong is a pod reading a conversation while the
archiver deletes its messages, getting an empty transcript, and believing it.

So every statement that reads or writes a unit's rows reads the parent's
`storage` in the same statement: a CTE over the parent on reads, and on
writes the parent update that's usually already there (`appendMessages`
allocates `next_position` from the conversation row). One statement sees one
snapshot. If the parent says `cold`, the adapter throws `Archived(unit)`; a
`Residency` service catches it, restores the unit and retries once.

The archiver's swap is one transaction that locks the parent, sets `cold`
and deletes the rows, so no snapshot sees half of it. The hot path gets no
extra round trip.

The memory adapters throw the same `Archived`, so the restore logic runs in
the tests that don't have Docker.

## Archiving

A sweep job under `sweep_lease`, like the others.

1. Pick a batch with `FOR UPDATE SKIP LOCKED`, without holding the lock past
   picking. A conversation qualifies when it's idle, has no unfinished run,
   and wasn't touched within `ARCHIVE_AFTER`. A run tree qualifies when every
   run in it has finished, nothing in it has an open interrupt, its group (if
   any) has settled, and it ended before `ARCHIVE_AFTER`.
2. Read the unit at its current `version` and upload it as one gzipped JSON
   object: `tenants/{tenant}/conversations/{id}/v{version}.json.gz`, or
   `.../runs/{rootId}/...`. A key is written once and never overwritten.
3. Swap: lock the parent, check `version` hasn't moved, delete the rows, set
   `cold` and `archive_ref`. If it moved, someone wrote in between; leave it
   hot and let the orphan sweep have the object.

If `archive_ref.version` already equals `version` (it was restored and only
read since), skip the upload and just swap.

## Restoring

Lock the parent. If it's still `cold`, fetch the object, insert its rows in
bulk (`unnest` or `COPY`), set `hot`. Two pods restoring at once queue on the
lock, and the second finds it `hot` and returns; a per-pod single-flight map
keeps one pod from fetching the same object twice.

The object stays in the bucket after a restore. That is what makes the
skip-the-upload case above possible, so a conversation someone opens to read
and then leaves goes back to cold for the cost of a delete.

## The bucket

```ts
interface ArchiveStore {
  put(key: string, body: Uint8Array, meta: Record<string, string>): Promise<void>;
  get(key: string): Promise<Uint8Array | null>;
  delete(key: string): Promise<void>;
  deletePrefix(prefix: string): Promise<void>;
}
```

Adapters: S3 (`@aws-sdk/client-s3` is already a dependency, and GCS takes the
same API with HMAC keys), filesystem for local runs, memory for tests. The
bucket and `ARCHIVE_AFTER` come from deployment config. With no bucket
configured nothing is archived.

## Things that need their own handling

- **Object format.** Archived objects outlive deploys, so unlike the wire and
  the schema they can't just change shape. Each carries `formatVersion`, and
  restore reads every version still in a bucket.
- **Tenant deletion.** FK cascades don't reach the bucket. Deleting a tenant
  also calls `deletePrefix('tenants/{id}/')`.
- **Orphans.** An object no `archive_ref` points to, older than a day, is
  deleted by a sweep (or a bucket lifecycle rule plus a tag set at swap).
- **Encryption.** These are customers' conversations: bucket-side encryption
  with KMS. Per-tenant keys through the vault's KMS adapter can come later.
- **Metrics.** Units archived and restored, restore latency, bytes each way,
  and restores per unit: the same conversation coming back over and over
  means `ARCHIVE_AFTER` is too short for that tenant.
- **Readers of old data.** Fork copies rows, `AttemptChunks` rebuilds from the
  transcript, compaction reads from its marker, SSE replays an old run. All go
  through the ports, so the guard covers them, but each gets a test that
  starts from a cold unit.

## Order of work

0. Measure prod: `pg_total_relation_size` for `message`, `frame`,
   `frame_event`, `interrupt` and `run`, and how much of `run` is
   `definition` and `input`. If run trees are small next to messages, they
   can wait.
1. `ArchiveStore` and its adapters.
2. Conversations: columns, guard, `Residency`, the archive sweep, restore.
   Race tests for an archive against an append, and two restores at once.
3. Run trees, the same way.
4. Tenant deletion, orphans, metrics.

## Open decisions

- **A read brings a unit back**, the same as a write. The alternative is to
  serve reads from the bucket and restore only on a write, which is cheaper
  for someone browsing old chats but gives every read path two sources. The
  skip-the-upload rule makes bringing back on read cheap enough to start with.
- **A run waiting on an interrupt is never archived**, however long it
  waits, so the harness never meets a cold run that's still going. An
  approval left open for months would be the reason to revisit this.
- **Only whole conversations go cold.** Later, messages before the
  compaction marker could go on their own while the conversation stays hot:
  the model never sees them, only the UI and an audit do. That suits a
  long-lived conversation that's never idle long enough to archive whole.

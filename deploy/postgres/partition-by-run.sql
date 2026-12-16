-- run, frame, interrupt and frame_event as tables range-partitioned by run.
-- docs/partitioning.md says why and how to keep them. Run once, after
-- migrations, with nothing writing to the database:
--
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f deploy/postgres/partition-by-run.sql
--
-- Every row is kept: each table's rows become its DEFAULT partition. Every
-- index and constraint keeps its name, so later migrations that name one still
-- find it. Then add ranged partitions ahead of time with
-- junction_add_run_partition, below.
BEGIN;

-- The lowest run id made at `at`: `run_` and 12 hex of milliseconds since the
-- epoch, as `newIdValue` makes them. A period's partition holds the run ids
-- from its start's bound up to its end's.
CREATE OR REPLACE FUNCTION junction_run_bound(at timestamptz) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT 'run_' || lpad(to_hex((extract(epoch FROM at) * 1000)::bigint), 12, '0')
$$;

DO $$
DECLARE
  tables CONSTANT text[] := ARRAY['run', 'frame', 'interrupt', 'frame_event'];
  keys CONSTANT text[] := ARRAY['id', 'run_id', 'run_id', 'run_id'];
  n int;
  fk record;
  ix record;
  fks jsonb := '[]';
  defs jsonb;
  item jsonb;
BEGIN
  -- Foreign keys on or to the four tables, set aside and added again once
  -- they are partitioned. Not run's own parent_run_id key: a child run made in
  -- a later period than its parent would point across periods, and the
  -- earlier one could never be detached while the later is attached. Runs are
  -- never deleted, so it only ever checked inserts.
  FOR fk IN
    SELECT conrelid::regclass::text AS tbl, conname, pg_get_constraintdef(oid) AS def
    FROM pg_constraint
    WHERE contype = 'f' AND (conrelid::regclass::text = ANY (tables) OR confrelid::regclass::text = ANY (tables))
  LOOP
    IF NOT (fk.tbl = 'run' AND fk.def LIKE 'FOREIGN KEY (parent_run_id)%') THEN
      fks := fks || jsonb_build_object('tbl', fk.tbl, 'name', fk.conname, 'def', fk.def);
    END IF;
    EXECUTE format('ALTER TABLE %I DROP CONSTRAINT %I', fk.tbl, fk.conname);
  END LOOP;

  FOR n IN 1 .. array_length(tables, 1) LOOP
    -- Its indexes as they are now, constraints' among them, to make again on
    -- the partitioned table under the same names.
    defs := '[]';
    FOR ix IN
      SELECT i.relname AS name, pg_get_indexdef(i.oid) AS def, con.conname AS constraint_name, pg_get_constraintdef(con.oid) AS constraint_def
      FROM pg_index x
      JOIN pg_class i ON i.oid = x.indexrelid
      LEFT JOIN pg_constraint con ON con.conindid = i.oid AND con.conrelid = x.indrelid AND con.contype IN ('p', 'u')
      WHERE x.indrelid = tables[n]::regclass
    LOOP
      defs := defs || jsonb_build_object('name', ix.name, 'def', ix.def, 'constraint', ix.constraint_name, 'constraint_def', ix.constraint_def);
    END LOOP;

    EXECUTE format('ALTER TABLE %I RENAME TO %I', tables[n], tables[n] || '_default');
    FOR item IN SELECT * FROM jsonb_array_elements(defs) LOOP
      IF item ->> 'constraint' IS NOT NULL THEN
        EXECUTE format('ALTER TABLE %I RENAME CONSTRAINT %I TO %I', tables[n] || '_default', item ->> 'constraint', (item ->> 'constraint') || '_default');
      ELSE
        EXECUTE format('ALTER INDEX %I RENAME TO %I', item ->> 'name', (item ->> 'name') || '_default');
      END IF;
    END LOOP;

    EXECUTE format(
      'CREATE TABLE %I (LIKE %I INCLUDING DEFAULTS INCLUDING IDENTITY INCLUDING GENERATED INCLUDING STORAGE INCLUDING COMMENTS INCLUDING CONSTRAINTS) PARTITION BY RANGE (%I)',
      tables[n], tables[n] || '_default', keys[n]
    );
    FOR item IN SELECT * FROM jsonb_array_elements(defs) LOOP
      IF item ->> 'constraint' IS NOT NULL THEN
        EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I %s', tables[n], item ->> 'constraint', item ->> 'constraint_def');
      ELSE
        -- Captured before the rename, so it names the table and index as they were: now the partitioned ones.
        EXECUTE item ->> 'def';
      END IF;
    END LOOP;

    -- The old table, rows and all, as the partition for ids no range takes.
    -- Its indexes match the new ones and are attached to them.
    EXECUTE format('ALTER TABLE %I ATTACH PARTITION %I DEFAULT', tables[n], tables[n] || '_default');
  END LOOP;

  FOR item IN SELECT * FROM jsonb_array_elements(fks) LOOP
    EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I %s', item ->> 'tbl', item ->> 'name', item ->> 'def');
  END LOOP;
END $$;

-- A period's partition of each of the four tables, `{table}_{suffix}`, for the
-- runs made from `from_at` up to `to_at`. Each takes the storage settings of
-- its table's default partition (frame's and interrupt's autovacuum), which a
-- partitioned table cannot hold itself. Make them before the period starts:
-- with the default partition empty of that range, attaching is instant.
--
--   SELECT junction_add_run_partition('2026_11', '2026-11-01', '2026-12-01');
CREATE OR REPLACE FUNCTION junction_add_run_partition(suffix text, from_at timestamptz, to_at timestamptz) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  t text;
  options text;
BEGIN
  FOREACH t IN ARRAY ARRAY['run', 'frame', 'interrupt', 'frame_event'] LOOP
    EXECUTE format('CREATE TABLE IF NOT EXISTS %I PARTITION OF %I FOR VALUES FROM (%L) TO (%L)',
      t || '_' || suffix, t, junction_run_bound(from_at), junction_run_bound(to_at));
    SELECT array_to_string(reloptions, ', ') INTO options FROM pg_class WHERE oid = (t || '_default')::regclass;
    IF options IS NOT NULL THEN
      EXECUTE format('ALTER TABLE %I SET (%s)', t || '_' || suffix, options);
    END IF;
  END LOOP;
END $$;

-- Whether a period's partitions can be detached: no run in it is still going.
-- A run waiting weeks on an approval keeps its period attached.
CREATE OR REPLACE FUNCTION junction_run_partition_detachable(suffix text) RETURNS boolean
LANGUAGE plpgsql AS $$
DECLARE
  going boolean;
BEGIN
  EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I WHERE status IN (''queued'', ''running'', ''waiting''))', 'run_' || suffix) INTO going;
  RETURN NOT going;
END $$;

COMMIT;

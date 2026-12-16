import { afterAll, describe, expect, test } from 'bun:test';
import { is } from 'drizzle-orm';
import { PgTable, getTableConfig } from 'drizzle-orm/pg-core';
import pg from 'pg';
import { applyMigrations } from '../../src/database/migrations.js';
import * as schema from '../../src/database/schema.js';
import { TEST_URL } from '../support/database.js';

/**
 * Migrations are written by hand, so nothing generates them from `schema.ts`
 * and nothing else notices when the two disagree. This does: it applies
 * every migration to an empty database and compares what Postgres has with
 * what the Drizzle tables declare. A column added to a table and not to a
 * migration, or the other way round, fails here rather than at the first
 * query that touches it.
 *
 * Compared per table: the columns, each one's type, nullability and whether
 * it has a default (a generated column counts as having one), and the
 * primary key. Indexes and check constraints are the migration's alone.
 */
interface Column {
  type: string;
  notNull: boolean;
  hasDefault: boolean;
}

type Shape = Record<string, { columns: Record<string, Column>; primaryKey: string[] }>;

const name = `junction_schema_drift_${process.pid}`;
const url = TEST_URL.replace(/\/[^/?]+(\?|$)/, `/${name}$1`);

async function admin(sql: string): Promise<void> {
  const client = new pg.Client({ connectionString: TEST_URL });
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
}

afterAll(async () => {
  await admin(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
});

/** Drizzle's spelling of a type, as Postgres' `format_type` spells it. */
function normalised(type: string): string {
  const aliases: Record<string, string> = { serial: 'integer', bigserial: 'bigint', smallserial: 'smallint' };
  return (aliases[type] ?? type)
    .replace(/^varchar/, 'character varying')
    .replace(/^timestamp( \(\d+\))? with time zone$/, 'timestamp$1 with time zone')
    .replace(/\(\s*(\d+)\s*,\s*(\d+)\s*\)/, '($1,$2)');
}

function declared(): Shape {
  const shape: Shape = {};
  for (const value of Object.values(schema)) {
    if (!is(value, PgTable)) {
      continue;
    }
    const config = getTableConfig(value);
    const columns: Record<string, Column> = {};
    for (const column of config.columns) {
      const serial = /serial$/.test(column.getSQLType());
      columns[column.name] = {
        type: normalised(column.getSQLType()),
        // A primary key column is NOT NULL whether or not the declaration says so.
        notNull: column.notNull || column.primary,
        hasDefault: column.hasDefault || serial || column.generated !== undefined,
      };
    }
    const primaryKey = config.columns.filter((column) => column.primary).map((column) => column.name);
    for (const key of config.primaryKeys) {
      primaryKey.push(...key.columns.map((column) => column.name));
    }
    shape[config.name] = { columns, primaryKey: primaryKey.sort() };
  }
  return shape;
}

async function migrated(): Promise<Shape> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const { rows } = await client.query<{ table: string; column: string; type: string; not_null: boolean; has_default: boolean }>(`
      SELECT c.relname AS table, a.attname AS column, format_type(a.atttypid, a.atttypmod) AS type,
        a.attnotnull AS not_null, (a.atthasdef OR a.attgenerated <> '' OR a.attidentity <> '') AS has_default
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped
    `);
    const keys = await client.query<{ table: string; column: string }>(`
      SELECT c.relname AS table, a.attname AS column
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
      WHERE n.nspname = 'public' AND i.indisprimary
    `);
    const shape: Shape = {};
    for (const row of rows) {
      const table = shape[row.table] ?? { columns: {}, primaryKey: [] };
      table.columns[row.column] = { type: row.type, notNull: row.not_null, hasDefault: row.has_default };
      shape[row.table] = table;
    }
    for (const row of keys.rows) {
      shape[row.table]?.primaryKey.push(row.column);
    }
    for (const table of Object.values(shape)) {
      table.primaryKey.sort();
    }
    return shape;
  } finally {
    await client.end();
  }
}

describe('the migrations and schema.ts', () => {
  test('make the same tables, columns and primary keys', async () => {
    await admin(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin(`CREATE DATABASE ${name}`);
    await applyMigrations(url);
    expect(await migrated()).toEqual(declared());
  });
});

import { afterAll, describe, expect, test } from 'bun:test';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { MIGRATIONS_DIR, applyMigrations } from '../../src/database/migrations.js';
import { TEST_URL } from '../support/database.js';

/**
 * Each test starts from a database of its own. A later release is a copy of
 * the folder with one more migration: generated migrations are not written to
 * run twice, so "forget that one was applied and run it again" is not a state
 * a database can be put in.
 */
const created: string[] = [];
const folders: string[] = [];

async function run(sql: string, target: string) {
  const client = new pg.Client({ connectionString: target });
  await client.connect();
  try {
    return await client.query(sql);
  } finally {
    await client.end();
  }
}

async function freshDatabase(): Promise<string> {
  const name = `junction_migrations_${process.pid}_${created.length}`;
  await run(`CREATE DATABASE ${name}`, TEST_URL);
  created.push(name);
  return TEST_URL.replace(/\/[^/?]+(\?|$)/, `/${name}$1`);
}

interface Journal {
  entries: { idx: number; version: string; when: number; tag: string; breakpoints: boolean }[];
}

const journal = async (): Promise<Journal> => JSON.parse(await readFile(join(MIGRATIONS_DIR, 'meta/_journal.json'), 'utf8')) as Journal;

/** The migrations folder as a later release would have it: these ones, then `sql` as the next. */
async function withNext(sql: string): Promise<string> {
  const full = await journal();
  const folder = await mkdtemp(join(tmpdir(), 'junction-migrations-'));
  folders.push(folder);
  await mkdir(join(folder, 'meta'));
  for (const entry of full.entries) await copyFile(join(MIGRATIONS_DIR, `${entry.tag}.sql`), join(folder, `${entry.tag}.sql`));
  const last = full.entries.at(-1)!;
  const next = { ...last, idx: last.idx + 1, when: last.when + 1, tag: `${last.tag}_next` };
  await writeFile(join(folder, `${next.tag}.sql`), sql);
  await writeFile(join(folder, 'meta/_journal.json'), JSON.stringify({ ...full, entries: [...full.entries, next] }));
  return folder;
}

describe('migrations', () => {
  afterAll(async () => {
    for (const name of created) await run(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`, TEST_URL);
    for (const folder of folders) await rm(folder, { recursive: true, force: true });
  });

  test('an empty database is brought up to date, and a second run finds nothing to do', async () => {
    const url = await freshDatabase();
    const first = await applyMigrations(url);
    expect(first.applied).toBe(first.files);
    expect((await applyMigrations(url)).applied).toBe(0);
  }, 60_000);

  test('a database from an earlier release gets only the migrations added since', async () => {
    const url = await freshDatabase();
    const total = (await journal()).entries.length;
    expect((await applyMigrations(url)).applied).toBe(total);
    expect((await applyMigrations(url, { folder: await withNext('ALTER TABLE "tenant" ADD COLUMN "later" text;') })).applied).toBe(1);
  }, 60_000);

  test('a database migrated before the squash is refused whole, not half upgraded', async () => {
    const url = await freshDatabase();
    await run('CREATE SCHEMA drizzle', url);
    await run('CREATE TABLE drizzle.__drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint)', url);
    await run("INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES ('from-before', 1)", url);
    await expect(applyMigrations(url)).rejects.toThrow('squashed into one');
    expect((await run("SELECT to_regclass('tenant') AS t", url)).rows[0].t).toBeNull();
  }, 60_000);

  test('pods starting together apply the set once', async () => {
    const url = await freshDatabase();
    const results = await Promise.all([applyMigrations(url), applyMigrations(url), applyMigrations(url)]);
    expect(results.map((result) => result.applied).sort((a, b) => a - b)).toEqual([0, 0, results[0]?.files ?? -1]);
  }, 60_000);

  test('a migration that cannot get its lock steps back and tries again, rather than queueing live queries behind it', async () => {
    const url = await freshDatabase();
    await applyMigrations(url);
    // A release that alters `usage_record`, and a lock that alter has to wait for.
    const next = await withNext('ALTER TABLE "usage_record" ADD COLUMN "later" text;');
    const holder = new pg.Client({ connectionString: url });
    await holder.connect();
    await holder.query('BEGIN');
    await holder.query('LOCK TABLE usage_record IN ACCESS SHARE MODE');

    const lines: string[] = [];
    const applying = applyMigrations(url, { folder: next, log: (line) => lines.push(line) });
    await new Promise((done) => setTimeout(done, 6_000));
    await holder.query('COMMIT');
    await holder.end();

    expect((await applying).applied).toBe(1);
    expect(lines.some((line) => line.includes('trying again'))).toBe(true);
  }, 60_000);
});

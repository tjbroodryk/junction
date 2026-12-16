import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { LocalCipher } from '../../src/credentials/infrastructure/local-cipher.js';
import { PostgresSecretVault } from '../../src/credentials/infrastructure/postgres/postgres-secret-vault.js';
import { PgUnitOfWork } from '../../src/database/unit-of-work.js';
import { closeTestPool, testDb, truncateAll } from '../support/database.js';

describe('postgres secret vault', () => {
  const local = new LocalCipher(randomBytes(32).toString('base64'));
  const vault = (cipher = local) => new PostgresSecretVault(new PgUnitOfWork(testDb() as never), cipher);

  beforeEach(async () => {
    await truncateAll();
  });

  afterAll(async () => {
    await closeTestPool();
  });

  test('stores a secret sealed, reads it back, replaces it, and forgets it', async () => {
    const ref = await vault().put('tenant/a/provider/anthropic', 'sk-ant-1');
    const rows = await testDb().execute(sql`SELECT payload FROM secret`);
    expect(JSON.stringify(rows.rows)).not.toContain('sk-ant-1');
    expect(await vault().read(ref)).toBe('sk-ant-1');

    await vault().put('tenant/a/provider/anthropic', 'sk-ant-2');
    expect(await vault().read(ref)).toBe('sk-ant-2');

    await vault().forget(ref);
    expect(await vault().read(ref)).toBeNull();
  });

  test('a payload copied onto another secret does not open', async () => {
    await vault().put('tenant/a/provider/anthropic', 'sk-a');
    const ref = await vault().put('tenant/b/provider/anthropic', 'sk-b');
    await testDb().execute(
      sql`UPDATE secret SET payload = (SELECT payload FROM secret WHERE key = 'tenant/a/provider/anthropic') WHERE key = 'tenant/b/provider/anthropic'`,
    );
    await expect(vault().read(ref)).rejects.toThrow();
  });

  test('a deployment without the cipher a row was sealed with says so', async () => {
    const ref = await vault().put('k', 'v');
    await testDb().execute(sql`UPDATE secret SET cipher = 'kms'`);
    await expect(vault().read(ref)).rejects.toThrow('not configured for');
  });
});

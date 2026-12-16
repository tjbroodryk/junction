/**
 * Preloaded into a test run (`bun test --preload ./test/pooled/statement-sizes.ts`)
 * to record the longest SQL text the suite sends: RDS Proxy pins any
 * statement over 16 KB, parameters aside. Written on exit to
 * `STATEMENT_SIZES_OUT`, the ten longest with their first 200 characters.
 */
import { afterAll } from 'bun:test';
import { writeFileSync } from 'node:fs';
import pg from 'pg';

const out = process.env.STATEMENT_SIZES_OUT;
const longest: { bytes: number; text: string }[] = [];

const query = pg.Client.prototype.query;
pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
  const [config] = args;
  const text = typeof config === 'string' ? config : (config as { text?: unknown } | null)?.text;
  if (typeof text === 'string') {
    const bytes = Buffer.byteLength(text);
    if (longest.length < 10 || bytes > (longest.at(-1)?.bytes ?? 0)) {
      longest.push({ bytes, text: text.replace(/\s+/g, ' ').slice(0, 200) });
      longest.sort((a, b) => b.bytes - a.bytes);
      longest.length = Math.min(longest.length, 10);
    }
  }
  return (query as (...a: unknown[]) => unknown).apply(this, args);
} as typeof query;

// A preload's `afterAll` runs after every file; the last write has the whole run's.
afterAll(() => {
  if (out) {
    writeFileSync(out, `${JSON.stringify(longest, null, 2)}\n`);
  }
});

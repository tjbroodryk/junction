import { describe, expect, test } from 'bun:test';
import { FrameId, InterruptId, RunId, newIdValue } from '../../src/kernel/index.js';

describe('identifiers', () => {
  test('lead with the time they were made, so later ids sort after earlier ones', () => {
    expect(newIdValue('run', 0x0123456789ab)).toMatch(/^run_0123456789ab[0-9a-f]{12}$/);
    const ids = [Date.UTC(2026, 0, 1), Date.UTC(2026, 9, 20), Date.UTC(2031, 5, 1)].map((at) => newIdValue('run', at));
    expect([...ids].sort()).toEqual(ids);
  });

  test('keep the shape they had: prefix, underscore, 24 hex', () => {
    expect(RunId.create().value).toMatch(/^run_[0-9a-f]{24}$/);
  });

  test('made in the same millisecond still differ', () => {
    const ids = new Set(Array.from({ length: 10_000 }, () => newIdValue('run', 1)));
    expect(ids.size).toBe(10_000);
  });

  test("a frame's and an interrupt's ids begin with their run's, which can be read back off them", () => {
    const run = RunId.create().value;
    for (const [ids, prefix] of [[FrameId, 'frm'], [InterruptId, 'int']] as const) {
      const id = ids.forRun(run).value;
      expect(id).toMatch(new RegExp(`^${prefix}_${run}\\.[0-9a-f]{12}$`));
      expect(ids.runOf(id)).toBe(run);
    }
    // One a caller made up names no run.
    expect(InterruptId.runOf('int_run_b')).toBeNull();
    expect(FrameId.runOf('int_run_a.0123')).toBeNull();
  });
});

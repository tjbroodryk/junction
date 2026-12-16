import { describe, expect, test } from 'bun:test';
import type { WorkflowDefinition } from '@junction/shared/v1';
import { dedupeWindow } from '../../src/harness/domain/dedupe-window.js';
import { TENANT, settled, world } from './support.js';

describe('dedupeWindow', () => {
  const at = new Date('2026-10-11T23:30:00Z');

  test('labels the window in the node’s time zone', () => {
    expect(dedupeWindow(at, 'day')).toBe('2026-10-11');
    expect(dedupeWindow(at, 'day', 'Asia/Tokyo')).toBe('2026-10-12');
    expect(dedupeWindow(at, 'hour', 'Europe/London')).toBe('2026-10-12T00');
    expect(dedupeWindow(at, 'month', 'America/Los_Angeles')).toBe('2026-10');
  });

  test('weeks are ISO weeks, which can belong to the neighbouring year', () => {
    expect(dedupeWindow(new Date('2026-10-11T12:00:00Z'), 'week')).toBe('2026-W41');
    expect(dedupeWindow(new Date('2027-01-01T12:00:00Z'), 'week')).toBe('2026-W53');
    expect(dedupeWindow(new Date('2025-12-29T12:00:00Z'), 'week')).toBe('2026-W01');
  });
});

describe('dedupe node', () => {
  const digest: WorkflowDefinition = {
    kind: 'workflow',
    schemaVersion: 1,
    name: 'daily-digest',
    inputSchema: { type: 'object', properties: { user: { type: 'string' } }, required: ['user'] },
    nodes: [
      { id: 'once', type: 'dedupe', key: { $expr: 'input.user' }, window: 'day' },
      { id: 'send', type: 'value', value: { $tpl: 'digest for ${input.user}' } },
    ],
    output: { $expr: 'nodes.send.output' },
  };

  test('lets the first run per key per window through and skips the rest', async () => {
    const w = world();
    const first = await w.runs.start({ tenantId: TENANT, definition: digest, input: { user: 'ana' } });
    const second = await w.runs.start({ tenantId: TENANT, definition: digest, input: { user: 'ana' } });
    const other = await w.runs.start({ tenantId: TENANT, definition: digest, input: { user: 'bo' } });

    expect((await settled(w, first.run.id)).output).toBe('digest for ana');
    const skipped = await settled(w, second.run.id);
    expect(skipped.status).toBe('completed');
    expect(skipped.output).toBeNull();
    expect((await w.store.listFrames(second.run.id)).map((f) => f.key)).toEqual(['node:once']);
    expect((await settled(w, other.run.id)).output).toBe('digest for bo');
  });

  test('a new window lets the key through again', async () => {
    const w = world();
    const first = await w.runs.start({ tenantId: TENANT, definition: digest, input: { user: 'ana' } });
    await settled(w, first.run.id);
    w.clock.advance(24 * 60 * 60_000);
    const tomorrow = await w.runs.start({ tenantId: TENANT, definition: digest, input: { user: 'ana' } });
    expect((await settled(w, tomorrow.run.id)).output).toBe('digest for ana');
  });
});

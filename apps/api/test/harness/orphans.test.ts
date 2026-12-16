import { describe, expect, test } from 'bun:test';
import { TENANT, world } from './support.js';

describe('a run let go without being parked', () => {
  test('is due at once, so the sweeper finds it rather than leaving it running and unwatched', async () => {
    const w = world([{ text: 'hi' }]);
    const { run } = await w.runs.start({ tenantId: TENANT, definition: { kind: 'agent', name: 'agent', model: 'primary', compaction: 'off' }, input: 'go' });

    // Out of time before the first step: the advance claims the run and lets it go again,
    // neither parked nor ended. (The scheduler is not ticked, so nothing else touches it.)
    await w.harness.advance(run.id, { deadline: w.clock.now() });

    const after = await w.store.getRun(run.id);
    expect(after?.status).toBe('running');
    expect(after?.leasedBy).toBeNull();
    expect((await w.store.runsNeedingWake(w.clock.now(), 10)).map((owed) => owed.id)).toContain(run.id);
  });
});

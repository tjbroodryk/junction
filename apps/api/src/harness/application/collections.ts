import { Inject, Injectable, Logger } from '@nestjs/common';
import type { CollectionDefinition, CollectionFlush, CollectionFlushReason, DefinitionProblem } from '@junction/shared/v1';
import { checkExpression, evaluateExpression } from '@junction/workflow';
import { Cron } from 'croner';
import { CLOCK, DefinitionInvalid, NotFound, type Clock } from '../../kernel/index.js';
import { RunService } from './run.service.js';
import { workflowProblems } from './workflows.js';

/** Where collections and their items live. */
export interface CollectionStore {
  put(tenantId: string, name: string, definition: CollectionDefinition, nextFlushAt: Date | null): Promise<void>;
  get(tenantId: string, name: string): Promise<{ definition: CollectionDefinition; nextFlushAt: Date | null } | null>;
  /** Appends once per run and node path. Returns how many items are now waiting. */
  append(input: { tenantId: string; collection: string; item: unknown; runId: string; nodePath: string }): Promise<number>;
  pending(tenantId: string, name: string): Promise<number>;
  /**
   * Stamps waiting items with `flushId`, atomically, and returns them in the
   * order they arrived. With `exactly`, the oldest that many or none at all,
   * so a count flush never goes with a partial batch.
   */
  take(tenantId: string, name: string, flushId: string, exactly?: number): Promise<TakenItem[]>;
  /** Hands a flush's items back, for a flush whose run could not be started. */
  release(flushId: string): Promise<void>;
  due(now: Date, limit: number): Promise<{ tenantId: string; name: string }[]>;
  setNextFlush(tenantId: string, name: string, at: Date | null): Promise<void>;
}

export interface TakenItem {
  item: unknown;
  appendedAt: Date;
}

export const COLLECTION_STORE = Symbol('CollectionStore');

export interface CollectionView {
  name: string;
  definition: CollectionDefinition;
  /** Items appended and not yet flushed. */
  pending: number;
  nextFlushAt: Date | null;
}

const NAME = /^[a-z0-9][a-z0-9._-]{0,99}$/;

/**
 * Collections: `collect` nodes append, and a flush starts an ordinary run of
 * the workflow the collection carries, with a `CollectionFlush`. An append
 * that brings the waiting count to `maxItems` flushes that many; a cron
 * coming due (the sweeper calls `flushDue`) or a manual flush takes
 * everything. Only a manual flush starts a run with nothing in it.
 */
@Injectable()
export class CollectionService {
  private readonly logger = new Logger(CollectionService.name);

  constructor(
    @Inject(COLLECTION_STORE) private readonly store: CollectionStore,
    private readonly runs: RunService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async put(tenantId: string, name: string, definition: CollectionDefinition): Promise<{ name: string; nextFlushAt: Date | null }> {
    const problems = this.problems(name, definition);
    if (problems.length > 0) throw new DefinitionInvalid(problems);
    const nextFlushAt = this.nextFlush(definition);
    await this.store.put(tenantId, name, definition, nextFlushAt);
    return { name, nextFlushAt };
  }

  async get(tenantId: string, name: string): Promise<CollectionView> {
    const found = await this.store.get(tenantId, name);
    if (!found) throw new NotFound('collection', name);
    return { name, definition: found.definition, pending: await this.store.pending(tenantId, name), nextFlushAt: found.nextFlushAt };
  }

  /** A `collect` node's append, flushing a batch of `maxItems` for each full one waiting. */
  async append(input: { tenantId: string; collection: string; item: unknown; runId: string; nodePath: string }): Promise<void> {
    const found = await this.store.get(input.tenantId, input.collection);
    if (!found) throw new NotFound('collection', input.collection);
    let pending = await this.store.append(input);
    const batch = found.definition.maxItems;
    if (batch === undefined) return;
    while (pending >= batch) {
      // Null when a racing append's flush took the batch first.
      if (!(await this.flush(input.tenantId, input.collection, 'count'))) return;
      pending = await this.store.pending(input.tenantId, input.collection);
    }
  }

  /**
   * Starts the collection's workflow with what is waiting: a batch of
   * `maxItems` for `count`, everything otherwise. Null when there was nothing
   * to flush, which a manual flush never is.
   */
  async flush(tenantId: string, name: string, reason: CollectionFlushReason = 'manual'): Promise<{ runId: string; items: number } | null> {
    const found = await this.store.get(tenantId, name);
    if (!found) throw new NotFound('collection', name);
    const flushId = `flush_${crypto.randomUUID().replaceAll('-', '')}`;
    const taken = await this.store.take(tenantId, name, flushId, reason === 'count' ? found.definition.maxItems : undefined);
    if (taken.length === 0 && reason !== 'manual') return null;
    try {
      const { run } = await this.runs.start({
        tenantId,
        definition: { ...found.definition.workflow, kind: 'workflow' },
        input: this.flushInput(name, found.definition, taken, reason),
        trigger: 'system',
        idempotencyKey: `collection:${name}:${flushId}`,
        metadata: { collection: { name, flushId } },
      });
      return { runId: run.id, items: taken.length };
    } catch (error) {
      await this.store.release(flushId);
      throw error;
    }
  }

  private flushInput(name: string, definition: CollectionDefinition, taken: TakenItem[], reason: CollectionFlushReason): CollectionFlush {
    const items = taken.map(({ item }) => item);
    const flushedAt = this.clock.now().toISOString();
    const oldest = taken.reduce<number | null>((min, { appendedAt }) => Math.min(min ?? Infinity, appendedAt.getTime()), null);
    return {
      collection: name,
      items,
      count: items.length,
      ...(definition.reduce ? { reduced: this.reduced(name, definition.reduce, items) } : {}),
      window: { from: oldest === null ? null : new Date(oldest).toISOString(), to: flushedAt, flushedAt, reason },
    };
  }

  private reduced(name: string, reduce: Record<string, string>, items: unknown[]): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [key, expression] of Object.entries(reduce)) {
      try {
        out[key] = evaluateExpression(expression, { items }) ?? null;
      } catch (error) {
        // The items are already taken; a run with a null beats a collection that can never flush.
        this.logger.warn(`collection ${name}: reduce.${key} failed: ${String(error)}`);
        out[key] = null;
      }
    }
    return out;
  }

  /** The sweeper's hook: flush every collection whose cron has come due, and book the next. */
  async flushDue(limit = 100): Promise<number> {
    const now = this.clock.now();
    const due = await this.store.due(now, limit);
    for (const { tenantId, name } of due) {
      const found = await this.store.get(tenantId, name);
      try {
        await this.flush(tenantId, name, 'time');
      } catch (error) {
        this.logger.warn(`could not flush collection ${name} for ${tenantId}: ${String(error)}`);
      }
      await this.store.setNextFlush(tenantId, name, found ? this.nextFlush(found.definition) : null);
    }
    return due.length;
  }

  private nextFlush(definition: CollectionDefinition): Date | null {
    if (!definition.cron) return null;
    return new Cron(definition.cron, { timezone: definition.timezone }).nextRun(this.clock.now()) ?? null;
  }

  private problems(name: string, definition: CollectionDefinition): DefinitionProblem[] {
    const problems: DefinitionProblem[] = [];
    if (!NAME.test(name)) problems.push({ path: '/name', message: 'a collection name is lower-case letters, digits, ".", "_" or "-"' });
    if (!definition || typeof definition !== 'object') return [{ path: '/', message: 'a collection definition is an object' }];
    if (definition.maxItems === undefined && definition.cron === undefined) problems.push({ path: '/', message: 'a collection flushes on maxItems, a cron, or both' });
    if (definition.maxItems !== undefined && (!Number.isInteger(definition.maxItems) || definition.maxItems < 1)) {
      problems.push({ path: '/maxItems', message: 'maxItems is a whole number from 1' });
    }
    if (definition.cron !== undefined) {
      try {
        new Cron(definition.cron, { timezone: definition.timezone });
      } catch (error) {
        problems.push({ path: '/cron', message: `${JSON.stringify(definition.cron)} is not a cron expression: ${error instanceof Error ? error.message : String(error)}` });
      }
    }
    if (definition.reduce !== undefined) {
      if (!definition.reduce || typeof definition.reduce !== 'object' || Array.isArray(definition.reduce)) {
        problems.push({ path: '/reduce', message: 'reduce names CEL expressions over `items`' });
      } else {
        for (const [key, expression] of Object.entries(definition.reduce)) {
          const checked = typeof expression === 'string' ? checkExpression(expression, { items: 'list<dyn>' }) : { valid: false as const, message: 'not a string' };
          if (!checked.valid) problems.push({ path: `/reduce/${key}`, message: `${JSON.stringify(expression)} is not CEL over \`items\`: ${checked.message}` });
        }
      }
    }
    if (!definition.workflow || typeof definition.workflow !== 'object') {
      problems.push({ path: '/workflow', message: 'a collection carries the workflow its items go to' });
    } else {
      for (const problem of workflowProblems(definition.workflow)) problems.push({ ...problem, path: `/workflow${problem.path}` });
    }
    return problems;
  }
}

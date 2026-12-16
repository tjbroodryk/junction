import { Inject, Injectable } from '@nestjs/common';
import type { CompactionChoice, CompactionPolicy, ProcessDefinition } from '@junction/shared/v1';
import { InvariantViolation, NotFound } from '../../kernel/index.js';
import { DEFAULT_POLICY_NAME, PLATFORM_COMPACTION, compactionPolicyNameProblem, compactionProblems, resolveCompaction, type CompactionPolicyRecord } from '../domain/compaction.js';
import { MODEL_CATALOG, type ModelCatalog } from './model-catalog.js';

/** A tenant's named compaction policies. Plain config: overwritten in place, no versions. */
export interface CompactionPolicyStore {
  get(tenantId: string, name: string): Promise<CompactionPolicyRecord | null>;
  put(tenantId: string, name: string, policy: CompactionPolicy): Promise<CompactionPolicyRecord>;
  list(tenantId: string): Promise<CompactionPolicyRecord[]>;
  remove(tenantId: string, name: string): Promise<boolean>;
}

export const COMPACTION_POLICY_STORE = Symbol('CompactionPolicyStore');

/**
 * Compaction policies, and the one decision that uses them: what a run's
 * `compaction` is.
 *
 * Resolved once, when the run starts: a policy written on the definition, a
 * stored one by name, or else the tenant's `default`, or else the platform's.
 * The result is written onto the run's definition with its trigger worked
 * out for the run's model, so a policy edited later changes the runs started
 * after it and not the ones under way, and the orchestrator needs nothing but the
 * definition.
 */
@Injectable()
export class CompactionService {
  constructor(
    @Inject(COMPACTION_POLICY_STORE) private readonly store: CompactionPolicyStore,
    @Inject(MODEL_CATALOG) private readonly catalog: ModelCatalog,
  ) {}

  async put(tenantId: string, name: string, policy: unknown): Promise<CompactionPolicyRecord> {
    const nameProblem = compactionPolicyNameProblem(name);
    if (nameProblem) throw new InvariantViolation(nameProblem);
    const problems = compactionProblems(policy);
    if (problems.length > 0) throw new InvariantViolation(`The compaction policy is invalid: ${problems.join('; ')}.`);
    return this.store.put(tenantId, name, policy as CompactionPolicy);
  }

  async get(tenantId: string, name: string): Promise<CompactionPolicyRecord> {
    const stored = await this.store.get(tenantId, name);
    if (!stored) throw new NotFound('compaction policy', name);
    return stored;
  }

  async list(tenantId: string): Promise<CompactionPolicyRecord[]> {
    return this.store.list(tenantId);
  }

  async remove(tenantId: string, name: string): Promise<void> {
    if (!(await this.store.remove(tenantId, name))) throw new NotFound('compaction policy', name);
  }

  /** The definition with `compaction` as the run will carry it. Anything but an agent passes through. */
  async resolve(tenantId: string, definition: ProcessDefinition): Promise<ProcessDefinition> {
    if (definition.kind !== 'agent') return definition;
    const setting = definition.compaction;
    if (setting === 'off') return definition;
    // A policy already resolved resolves to itself: the trigger is a minimum.
    const policy = await this.policyFor(tenantId, setting ?? { kind: 'named', name: DEFAULT_POLICY_NAME });
    const model = await this.catalog.require(tenantId, definition.model);
    return { ...definition, compaction: { kind: 'policy', policy: resolveCompaction(policy, model.contextWindow) } };
  }

  /** The policy a choice names. The tenant's `default`, asked for when none was given, falls back to the platform's. */
  private async policyFor(tenantId: string, choice: CompactionChoice): Promise<CompactionPolicy> {
    switch (choice.kind) {
      case 'policy':
        return choice.policy;
      case 'named': {
        const stored = await this.store.get(tenantId, choice.name);
        if (stored) return stored.policy;
        if (choice.name === DEFAULT_POLICY_NAME) return PLATFORM_COMPACTION;
        throw new InvariantViolation(`There is no compaction policy named "${choice.name}".`);
      }
    }
  }
}

import type { DefinitionProblem, WorkflowDefinition } from '@junction/shared/v1';
import { DefinitionInvalid, InvariantViolation } from '../../kernel/index.js';
import { validateDefinition } from './run.service.js';

/**
 * Every problem with a workflow definition, as starting a run of it would
 * report them. Junction keeps no definitions: this checks one and forgets it.
 */
export function workflowProblems(definition: WorkflowDefinition): DefinitionProblem[] {
  try {
    validateDefinition({ ...definition, kind: 'workflow' });
    return [];
  } catch (error) {
    if (error instanceof DefinitionInvalid) return [...error.problems];
    if (error instanceof InvariantViolation) return [{ path: '', message: error.message }];
    throw error;
  }
}

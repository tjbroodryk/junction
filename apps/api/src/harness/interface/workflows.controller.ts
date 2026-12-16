import { Body, Controller, HttpCode, Post } from '@nestjs/common';
import type { DefinitionProblem, WorkflowDefinition } from '@junction/shared/v1';
import { InvariantViolation } from '../../kernel/index.js';
import { RequireAccess } from '../../tenancy/interface/access.decorator.js';
import { workflowProblems } from '../application/workflows.js';

/**
 * Checks a workflow without running it, for a build step or an editor.
 * Nothing is stored: a run always brings its own definition.
 */
@Controller('workflows')
export class WorkflowsController {
  @Post('validate')
  @HttpCode(200)
  @RequireAccess('tenant')
  validate(@Body() body: WorkflowDefinition): { valid: boolean; problems: DefinitionProblem[] } {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new InvariantViolation('The body is a workflow definition.');
    const problems = workflowProblems(body);
    return { valid: problems.length === 0, problems };
  }
}

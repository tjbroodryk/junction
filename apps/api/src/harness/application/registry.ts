import type { StepExecutor } from '../domain/orchestrator.js';
import { AdmitExecutor } from './executors/admit.executor.js';
import type { ExecutorRegistry, OrchestratorRegistry } from './harness.js';
import { AgentOrchestrator } from './orchestrators/agent.orchestrator.js';
import { ToolOrchestrator } from './orchestrators/tool.orchestrator.js';
import { WorkflowOrchestrator } from './orchestrators/workflow.orchestrator.js';

/**
 * Every process kind has an orchestrator. A kind without one does not
 * compile here, which is cheaper than the first run of that kind finding out.
 */
export function orchestrators(): OrchestratorRegistry {
  return {
    agent: new AgentOrchestrator(),
    tool: new ToolOrchestrator(),
    workflow: new WorkflowOrchestrator(),
  };
}

/** Executors keyed by the step kind they answer. Two claiming one kind is a wiring mistake. */
export function executors(list: readonly StepExecutor[]): ExecutorRegistry {
  const registry: ExecutorRegistry = {};
  // The harness's own step, not an orchestrator's, so every graph has it.
  for (const executor of [...list, new AdmitExecutor()]) {
    if (registry[executor.kind]) {
      throw new Error(`Two executors claim step kind "${executor.kind}"`);
    }
    registry[executor.kind] = executor;
  }
  return registry;
}

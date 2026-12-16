import type { ToolDefinition, WorkflowNode } from '@junction/shared/v1';
import type { CelDeclaration } from './cel.js';

type JsonSchema = Record<string, unknown>;

/**
 * A JSON Schema as a CEL declaration for the type checker. Objects with
 * properties become nested declarations so a misspelt field is caught; lists
 * of scalars keep their element type; anything this cannot express is `dyn`,
 * which checks nothing rather than refusing something valid. Numbers of
 * either JSON Schema type are doubles, matching how they arrive at run time.
 */
export function celType(schema: unknown): CelDeclaration {
  if (!schema || typeof schema !== 'object') return 'dyn';
  const s = schema as JsonSchema;
  if (Array.isArray(s.enum) && s.enum.every((value) => typeof value === 'string')) return 'string';
  switch (s.type) {
    case 'string':
      return 'string';
    case 'number':
    case 'integer':
      return 'double';
    case 'boolean':
      return 'bool';
    case 'array': {
      const item = celType(s.items);
      return typeof item === 'string' && item !== 'dyn' ? `list<${item}>` : 'list<dyn>';
    }
    case 'object': {
      const properties = s.properties as Record<string, unknown> | undefined;
      if (!properties || Object.keys(properties).length === 0 || s.additionalProperties === true) return 'map<string, dyn>';
      return Object.fromEntries(Object.entries(properties).map(([key, value]) => [key, celType(value)]));
    }
    default:
      return 'dyn';
  }
}

/** What a node's output looks like, when it can be known before the run. */
export function outputSchemaOf(node: WorkflowNode): JsonSchema | undefined {
  switch (node.type) {
    case 'value':
      return node.outputSchema;
    case 'llm':
      return node.outputSchema ?? { type: 'string' };
    case 'tool':
      return toolOutputSchema(node.tool);
    case 'human_input':
      return node.outputSchema;
    case 'wait':
      return { type: 'object', properties: { firedAt: { type: 'string' } }, required: ['firedAt'] };
    case 'map':
      return { type: 'array' };
    default:
      return undefined;
  }
}

export function toolOutputSchema(tool: ToolDefinition): JsonSchema | undefined {
  if (tool.type === 'direct') return tool.outputSchema;
  if (tool.type === 'agent') return tool.agent.outputSchema ?? { type: 'string' };
  return tool.workflow?.outputSchema;
}

/** What a tool accepts. An agent tool that declares nothing takes a prompt; a workflow tool, the workflow's input. */
export function toolInputSchema(tool: ToolDefinition): JsonSchema | undefined {
  if (tool.type === 'direct') return tool.inputSchema;
  if (tool.type === 'agent') {
    if (tool.inputSchema) return tool.inputSchema;
    // With its own prompt template, the input is whatever the template reads.
    if (tool.prompt) return { type: 'object' };
    return {
      type: 'object',
      properties: { prompt: { type: 'string', description: 'What the agent should do.' } },
      required: ['prompt'],
    };
  }
  return tool.inputSchema ?? tool.workflow?.inputSchema;
}

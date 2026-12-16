import type {
  AgentDefinition,
  AgentToolDefinition,
  DirectToolDefinition,
  ProcessDefinition,
  WorkflowDefinition,
} from '@junction/shared/v1';
import { fail, json, num, str, type Parsed } from './args.js';

/** The caller-run tools the CLI knows how to resolve. `--tools read_file,search`. */
export const KNOWN_TOOLS: Record<string, DirectToolDefinition> = {
  read_file: {
    type: 'direct',
    name: 'read_file',
    description: 'Reads a file the caller has access to.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  },
  search: {
    type: 'direct',
    name: 'search',
    description: 'Searches the web.',
    inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
  },
  send_email: {
    type: 'direct',
    name: 'send_email',
    description: 'Sends an email. Mutating.',
    inputSchema: {
      type: 'object',
      properties: { to: { type: 'string' }, body: { type: 'string' } },
      required: ['to', 'body'],
    },
  },
};

/**
 * Builds a definition from flags, or loads one from `--definition file.json`.
 *
 * The synthetic models script their turns through `providerOptions`, so
 * `--turns '[{"toolCalls":[...]},{}]'` is how an agent is told to call a tool
 * once and then answer, and `--tool-calls read_file` is the shorthand for
 * exactly that.
 */
export async function definitionFrom(kind: string, parsed: Parsed): Promise<ProcessDefinition> {
  const fromFile = await json<ProcessDefinition | null>(parsed.flags, 'definition', null);
  if (fromFile) return fromFile;

  const model = str(parsed.flags, 'model', 'synthetic-fast') as string;
  const tools = (str(parsed.flags, 'tools', '') as string).split(',').map((t) => t.trim()).filter(Boolean).map(toolByName);
  const system = str(parsed.flags, 'system');
  const approval = parsed.flags.manual ? { mode: 'manual' as const } : undefined;
  const settings = await syntheticSettings(parsed);

  switch (kind) {
    case 'agent': {
      const agents = (str(parsed.flags, 'agents', '') as string)
        .split(',')
        .map((a) => a.trim())
        .filter(Boolean)
        .map((name): AgentToolDefinition => ({
          type: 'agent',
          name,
          description: `Delegates to the ${name} sub-agent.`,
          agent: { name, model: str(parsed.flags, 'sub-model', model) as string, settings: { providerOptions: { synthetic: { outputTokens: 24 } } } },
        }));
      const outputSchema = await json<Record<string, unknown> | undefined>(parsed.flags, 'output-schema', undefined);
      if (outputSchema && settings?.providerOptions?.synthetic) {
        // The final turn must be JSON the schema accepts; `--final-text` says what.
        const synthetic = settings.providerOptions.synthetic as Record<string, unknown>;
        const turns = (synthetic.turns as Record<string, unknown>[] | undefined) ?? [{}];
        turns[turns.length - 1] = { ...turns[turns.length - 1], text: str(parsed.flags, 'final-text', '{"score": 4}') };
        synthetic.turns = turns;
      }
      const definition: AgentDefinition = {
        kind: 'agent',
        name: str(parsed.flags, 'name', 'cli-agent') as string,
        model,
        system,
        tools: [...tools, ...agents],
        approval,
        maxTurns: num(parsed.flags, 'max-turns', 10),
        settings,
        ...(outputSchema ? { outputSchema } : {}),
      };
      return definition;
    }
    case 'tool': {
      const [tool] = tools;
      if (!tool) fail('`run tool` needs --tools <name>');
      return { kind: 'tool', tool, approval };
    }
    case 'workflow': {
      const definition = await json<WorkflowDefinition | null>(parsed.flags, 'workflow', null);
      if (!definition) return exampleWorkflow(model);
      return definition;
    }
    default:
      return fail(`Unknown process kind "${kind}". Use agent, tool or workflow.`);
  }
}

function toolByName(name: string): DirectToolDefinition {
  const known = KNOWN_TOOLS[name];
  if (known) return known;
  return { type: 'direct', name, description: `The ${name} tool.`, inputSchema: { type: 'object' } };
}

/**
 * `--tool-calls read_file,search` scripts a synthetic model to call those on
 * its first turn and answer on the second. `--turns` takes the raw script.
 * `--fail-first 503` makes the first attempt fail with that status, to watch a
 * retry and a failover happen.
 */
async function syntheticSettings(parsed: Parsed): Promise<AgentDefinition['settings']> {
  const synthetic: Record<string, unknown> = {
    ttftMs: num(parsed.flags, 'ttft-ms', 60),
    tokensPerSecond: num(parsed.flags, 'tps', 400),
    outputTokens: num(parsed.flags, 'output-tokens', 48),
  };
  const turns = await json<unknown[] | null>(parsed.flags, 'turns', null);
  const toolCalls = str(parsed.flags, 'tool-calls');
  if (turns) {
    synthetic.turns = turns;
  } else if (toolCalls) {
    const names = toolCalls.split(',').map((t) => t.trim()).filter(Boolean);
    synthetic.turns = [
      { toolCalls: names.map((toolName) => ({ toolName, input: exampleInput(toolName) })), finishReason: 'tool-calls' },
      {},
    ];
  }
  if (parsed.flags['fail-first']) {
    // Fails the first N calls in this pod, whichever turn they are; with
    // the default retry policy the second attempt lands ten seconds later.
    synthetic.failWith = { status: num(parsed.flags, 'fail-first', 503), times: num(parsed.flags, 'fail-times', 1) };
  }
  return { providerOptions: { synthetic } };
}

function exampleInput(toolName: string): unknown {
  switch (toolName) {
    case 'read_file':
      return { path: 'README.md' };
    case 'search':
      return { query: 'durable agent harness' };
    case 'send_email':
      return { to: 'someone@example.com', body: 'hello' };
    default:
      // What a sub-agent's default schema asks for; an untyped direct tool accepts it too.
      return { prompt: `Do the ${toolName} part.` };
  }
}

/** The ticket-QA shape from the requirements: a guard, two scorers in parallel, a summary. */
export function exampleWorkflow(model: string): WorkflowDefinition {
  const scorer = (id: string, rubric: string) => ({
    id,
    type: 'llm' as const,
    model,
    prompt: { $tpl: `Score this ticket for ${rubric}: \${input.text}` },
    output: { type: 'object', properties: { score: { type: 'number' } }, required: ['score'] },
    // A synthetic model cannot invent JSON, so the scorer is told what to say.
    settings: { providerOptions: { synthetic: { text: '{"score": 4}' } } },
  });
  return {
    kind: 'workflow',
    schemaVersion: 1,
    name: 'ticket-qa',
    inputSchema: { type: 'object', properties: { channel: { type: 'string' }, text: { type: 'string' } }, required: ['channel', 'text'] },
    nodes: [
      { id: 'only_support', type: 'guard', when: { $expr: "input.channel in ['web', 'email']" } },
      scorer('completion', 'answer completion'),
      scorer('accuracy', 'handling accuracy'),
    ],
    output: { completion: { $expr: 'nodes.completion.output' }, accuracy: { $expr: 'nodes.accuracy.output' } },
  };
}

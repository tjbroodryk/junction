import { MODEL, READ_FILE, resolveEverything, driveRun, synthetic } from './lib.js';

/**
 * The shapes of work the harness runs, each as one function a k6 scenario
 * can call. All of them go through the synthetic provider.
 */

/** One model turn, no tools: the floor for everything else. */
export function plainAnswer(tenant) {
  return driveRun(
    tenant,
    {
      definition: { kind: 'agent', name: 'plain-answer', model: MODEL, settings: { providerOptions: { synthetic: synthetic() } } },
      input: { prompt: 'Say something short.' },
      trigger: 'batch',
    },
    resolveEverything,
    { scenario: 'plain_answer' },
  );
}

/** A chat turn: the model calls a tool, the caller resolves it, the model replies. Interactive, so it goes first in line. */
export function chatRoundtrip(tenant) {
  return driveRun(
    tenant,
    {
      definition: {
        kind: 'agent',
        name: 'chat-roundtrip',
        model: MODEL,
        tools: [READ_FILE],
        maxTurns: 3,
        settings: { providerOptions: { synthetic: synthetic({ turns: [{ toolCalls: [{ toolName: 'read_file', input: { path: 'a.ts' } }], finishReason: 'tool-calls' }, {}] }) } },
      },
      input: { prompt: 'Read a.ts' },
      trigger: 'chat',
      priority: 9,
    },
    resolveEverything,
    { scenario: 'chat_roundtrip' },
  );
}

/** The agent loop: tool on turn one, answer on turn two. */
export function agentLoop(tenant, turns) {
  const count = turns || Number(__ENV.AGENT_TOOL_TURNS || 2);
  const script = [];
  for (let i = 0; i < count; i += 1) script.push({ toolCalls: [{ toolName: 'read_file', input: { path: `file-${i}.ts` } }], finishReason: 'tool-calls' });
  script.push({});
  return driveRun(
    tenant,
    {
      definition: {
        kind: 'agent',
        name: 'agent-loop',
        model: MODEL,
        tools: [READ_FILE],
        maxTurns: count + 2,
        settings: { providerOptions: { synthetic: synthetic({ turns: script }) } },
      },
      input: { prompt: 'Read the files and summarise.' },
      trigger: 'api',
    },
    resolveEverything,
    { scenario: 'agent_loop' },
  );
}

/** Manual mode: every tool call waits for an approval first. */
export function approvalGate(tenant) {
  return driveRun(
    tenant,
    {
      definition: {
        kind: 'agent',
        name: 'approval-gate',
        model: MODEL,
        tools: [READ_FILE],
        approval: { mode: 'manual' },
        maxTurns: 3,
        settings: { providerOptions: { synthetic: synthetic({ turns: [{ toolCalls: [{ toolName: 'read_file', input: { path: 'secret' } }], finishReason: 'tool-calls' }, {}] }) } },
      },
      input: { prompt: 'Read the secret file.' },
    },
    resolveEverything,
    { scenario: 'approval_gate' },
  );
}

/** Two sub-agents in one turn, run by the harness itself: no caller work. */
export function subAgents(tenant) {
  const child = (name) => ({ name, model: MODEL, settings: { providerOptions: { synthetic: synthetic({ outputTokens: 16 }) } } });
  return driveRun(
    tenant,
    {
      definition: {
        kind: 'agent',
        name: 'sub-agents',
        model: MODEL,
        tools: [
          { type: 'agent', name: 'left', agent: child('left') },
          { type: 'agent', name: 'right', agent: child('right') },
        ],
        maxTurns: 3,
        settings: {
          providerOptions: {
            synthetic: synthetic({
              turns: [
                {
                  toolCalls: [
                    { toolName: 'left', input: { prompt: 'l' } },
                    { toolName: 'right', input: { prompt: 'r' } },
                  ],
                  finishReason: 'tool-calls',
                },
                {},
              ],
            }),
          },
        },
      },
      input: { prompt: 'Ask both.' },
    },
    resolveEverything,
    { scenario: 'sub_agents' },
  );
}

/** The ticket-QA workflow: a guard, N scorers side by side, a summary of their scores. */
export function ticketQaDefinition(scorers) {
  const nodes = [{ id: 'gate', type: 'guard', when: { $expr: "input.channel in ['web', 'email']" } }];
  const summary = {};
  for (let i = 0; i < scorers; i += 1) {
    const id = `score_${i}`;
    nodes.push({
      id,
      type: 'llm',
      model: MODEL,
      prompt: { $tpl: `Score rubric ${i}: \${input.text}` },
      settings: { providerOptions: { synthetic: synthetic({ outputTokens: 8 }) } },
    });
    summary[id] = { $expr: `nodes.${id}.output` };
  }
  nodes.push({ id: 'summary', type: 'value', value: summary });
  return {
    kind: 'workflow',
    schemaVersion: 1,
    name: 'k6.ticket-qa',
    inputSchema: {
      type: 'object',
      properties: { channel: { type: 'string' }, text: { type: 'string' } },
      required: ['channel', 'text'],
    },
    nodes,
    output: { $expr: 'nodes.summary.output' },
  };
}

export function workflowFanout(tenant, scorers, groupKey) {
  return driveRun(
    tenant,
    {
      definition: ticketQaDefinition(scorers || Number(__ENV.WORKFLOW_SCORERS || 4)),
      input: { channel: 'web', text: 'My order never arrived.' },
      trigger: 'batch',
      groupKey,
    },
    resolveEverything,
    { scenario: 'workflow_fanout' },
  );
}

/** A map over the input's list, a model call per item. */
export function shoutDefinition() {
  return {
    kind: 'workflow',
    schemaVersion: 1,
    name: 'k6.shout-each',
    inputSchema: {
      type: 'object',
      properties: { list: { type: 'array', items: { type: 'string' } } },
      required: ['list'],
    },
    nodes: [
      {
        id: 'each',
        type: 'map',
        items: { $expr: 'input.list' },
        as: 'item',
        block: {
          nodes: [
            // biome-ignore lint/suspicious/noTemplateCurlyInString: a CEL template for the workflow, not a JS one
            { id: 'shout', type: 'llm', model: MODEL, prompt: { $tpl: 'Shout ${item}' }, settings: { providerOptions: { synthetic: synthetic({ outputTokens: 4 }) } } },
          ],
          output: { $expr: 'nodes.shout.output' },
        },
      },
    ],
    output: { $expr: 'nodes.each.output' },
  };
}

export function mapEach(tenant, items) {
  const count = items || Number(__ENV.MAP_ITEMS || 5);
  const list = [];
  for (let i = 0; i < count; i += 1) list.push(`item ${i}`);
  return driveRun(
    tenant,
    { definition: shoutDefinition(), input: { list }, trigger: 'batch' },
    resolveEverything,
    { scenario: 'map_each' },
  );
}

/**
 * A provider outage: the first two calls fail with a 500 and the retry
 * carries the run through. With `plugins` naming a fallback the deployment
 * defines (`FALLBACK_PLUGIN`, see docs/plugins.md), the fallback plugin can
 * move it to the next model as well. The failure count is per script per API
 * pod, so under several replicas each pod owes its own two failures; the run
 * still completes.
 */
export function flakyProvider(tenant, plugins) {
  return driveRun(
    tenant,
    {
      definition: {
        kind: 'agent',
        name: 'flaky-provider',
        model: MODEL,
        ...(plugins && plugins.length > 0 ? { plugins } : {}),
        retry: { maxAttempts: 4, initialDelayMs: 200, maxDelayMs: 1000 },
        settings: { providerOptions: { synthetic: synthetic({ failWith: { status: 500, times: 2 }, seed: Date.now() }) } },
      },
      input: { prompt: 'Survive.' },
    },
    resolveEverything,
    { scenario: 'flaky_provider' },
  );
}

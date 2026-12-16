import type { WorkflowDefinition } from '@junction/shared/v1';

/** The example from docs/workflows.md. */
export function ticketTriage(): WorkflowDefinition {
  return {
    kind: 'workflow',
    schemaVersion: 1,
    name: 'ticket-triage',
    inputSchema: {
      type: 'object',
      properties: { ticket: { type: 'object', properties: { text: { type: 'string' }, channel: { type: 'string' } }, required: ['text', 'channel'] } },
      required: ['ticket'],
    },
    nodes: [
      { id: 'support', type: 'guard', when: { $expr: "input.ticket.channel in ['web', 'email']" } },
      {
        id: 'classify',
        type: 'llm',
        model: 'claude-sonnet-5-5',
        prompt: { $tpl: 'Classify this ticket:\n${input.ticket.text}' },
        outputSchema: { type: 'object', properties: { label: { enum: ['bug', 'billing', 'other'] } }, required: ['label'] },
      },
      {
        id: 'docs',
        type: 'tool',
        tool: { type: 'direct', name: 'search_docs', inputSchema: { type: 'object' }, outputSchema: { type: 'array' } },
        args: { query: { $expr: 'input.ticket.text' } },
        policy: { onError: 'continue' },
      },
      {
        id: 'score',
        type: 'map',
        items: { $expr: 'nodes.docs.error == null ? nodes.docs.output : []' },
        as: 'doc',
        concurrency: 5,
        block: {
          nodes: [
            {
              id: 'relevance',
              type: 'llm',
              model: 'claude-haiku-4-5',
              prompt: { $tpl: 'Is this relevant?\n${doc.text}' },
              outputSchema: { type: 'object', properties: { score: { type: 'number' } }, required: ['score'] },
            },
          ],
          output: { id: { $expr: 'doc.id' }, score: { $expr: 'nodes.relevance.output.score' } },
        },
      },
      {
        id: 'route',
        type: 'branch',
        cases: [
          {
            when: { $expr: "nodes.classify.output.label == 'bug'" },
            block: {
              nodes: [{ id: 'investigate', type: 'tool', tool: { type: 'workflow', name: 'investigate', workflow: { schemaVersion: 1, name: 'investigate-bug', inputSchema: { type: 'object' }, nodes: [], output: { note: 'looked' } } }, args: { ticket: { $expr: 'input.ticket' } } }],
              output: { $expr: 'nodes.investigate.output' },
            },
          },
        ],
        else: { nodes: [], output: { handled: false } },
      },
    ],
    output: {
      label: { $expr: 'nodes.classify.output.label' },
      relevant: { $expr: 'nodes.score.output.filter(d, d.score > 0.5)' },
      route: { $expr: 'nodes.route.output' },
    },
  };
}

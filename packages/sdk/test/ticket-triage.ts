import { z } from 'zod';
import { $, tools, workflow } from '../src/index.js';

const searchDocs = tools.direct('search_docs', {
  input: z.object({ query: z.string() }),
  output: z.array(z.object({ id: z.string(), text: z.string() })),
});

const investigateBug = tools.workflow(
  workflow('investigate-bug', { input: z.object({ ticket: z.object({ text: z.string() }) }) }, (w) => {
    const note = w.value('note', w.t`looked at ${w.input.ticket.text}`);
    return { note: note.output };
  }),
);

/** The docs example, as the SDK writes it. Shared with the API's end-to-end test. */
export const ticketTriage = workflow(
  'ticket-triage',
  { input: z.object({ ticket: z.object({ text: z.string(), channel: z.string() }) }) },
  (w) => {
    w.guard('support', $.in(w.input.ticket.channel, ['web', 'email']));

    const classify = w.llm('classify', {
      model: 'primary',
      prompt: w.t`Classify this ticket:\n${w.input.ticket.text}`,
      output: z.object({ label: z.enum(['bug', 'billing', 'other']) }),
    });

    const docs = w.tool('docs', searchDocs, { query: w.input.ticket.text }, { onError: 'continue' });

    const score = w.map('score', $.ifElse($.isNull(docs.error), docs.output, []), { as: 'doc', concurrency: 5 }, (m, doc) => {
      const relevance = m.llm('relevance', {
        model: 'cheap',
        prompt: m.t`Is this relevant?\n${doc.text}`,
        output: z.object({ score: z.number() }),
      });
      return { id: doc.id, score: relevance.output.score };
    });

    const route = w.branch('route', [[$.eq(classify.output.label, 'bug'), (b) => b.tool('investigate', investigateBug, { ticket: w.input.ticket }).output]], {
      else: () => ({ handled: false }),
    });

    return {
      label: classify.output.label,
      relevant: $.filter(score.output, (d) => $.gt(d.score, 0.5)),
      route: route.output,
    };
  },
);

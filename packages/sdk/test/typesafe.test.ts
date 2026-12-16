import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { jsonSchema } from '../src/schema.js';
import { $, typesafe, workflow } from '../src/index.js';

describe('typesafe questions', () => {
  test('carry the question into the JSON Schema, beside the shape of the answer', () => {
    const schema = jsonSchema(
      z.object({
        team: typesafe.choice('Which team should handle this?', { billing: 'Payments, refunds', technical: null }),
        urgent: typesafe.noul('Does this convey urgency?', { true: 'Explicitly time-sensitive' }),
        frustration: typesafe.score('How frustrated is the customer?', ['Calm', 'Frustrated', 'Very angry']),
      }),
    ) as { properties: Record<string, Record<string, unknown>> };

    expect(schema.properties.team?.['x-typesafe']).toEqual({ type: 'choice', instructions: 'Which team should handle this?', criteria: { billing: 'Payments, refunds', technical: null } });
    expect(schema.properties.urgent?.['x-typesafe']).toEqual({ type: 'noul', instructions: 'Does this convey urgency?', criteria: { true: 'Explicitly time-sensitive' } });
    expect(schema.properties.frustration?.['x-typesafe']).toMatchObject({ type: 'score', criteria: ['Calm', 'Frustrated', 'Very angry'] });
    expect(schema.properties.team?.properties).toMatchObject({ choice: { enum: ['billing', 'technical'] } });
  });

  test('type the answer in a workflow', () => {
    workflow('triage', { input: z.object({ text: z.string() }) }, (w) => {
      const triage = w.llm('triage', { model: 'jev', prompt: w.input.text, output: z.object({ team: typesafe.choice('Which team?', { billing: null, technical: null }) }) });
      $.eq(triage.output.team.choice, 'billing');
      // @ts-expect-error 'sales' is not one of the options
      $.eq(triage.output.team.choice, 'sales');
      return { team: triage.output.team.choice, sure: triage.output.team.confidence };
    });
  });
});

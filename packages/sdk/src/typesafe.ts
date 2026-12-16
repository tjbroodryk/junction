import { z } from 'zod';

/** Instructions or criteria: text, or structure the question refers to by field name. */
type Rubric = string | Record<string, unknown> | unknown[];

/**
 * Questions for a TypeSafe decision model (Jev), as output schema fields.
 * Each one is asked as written, and its field holds the whole typed answer,
 * probabilities and confidence included:
 *
 * ```ts
 * w.llm('triage', {
 *   model: 'jev',
 *   prompt: w.input.ticket,
 *   output: z.object({
 *     team: typesafe.choice('Which team should handle this?', { billing: 'Payments, refunds', technical: 'Bugs, outages' }),
 *     urgent: typesafe.noul('Does this convey urgency?'),
 *   }),
 * });
 * // triage.output.team.choice is 'billing' | 'technical'; .confidence is how sure it is.
 * ```
 *
 * A plain `z.boolean()`, `z.enum([...])` or `z.number().min(0).max(1)` with a
 * `.describe()` works too, and reads back as just the value.
 */
export const typesafe = {
  /** A yes/no question: `noul` is the probability the answer is yes. */
  noul(instructions: Rubric, criteria?: { true?: Rubric; false?: Rubric }) {
    return z.object({ type: z.literal('noul'), noul: z.number() }).meta({ 'x-typesafe': { type: 'noul', instructions, ...(criteria ? { criteria } : {}) } });
  },

  /** One option from a set: `choice` is the likeliest, with every option's probability and a confidence. */
  choice<const K extends string>(instructions: Rubric, options: Record<K, Rubric | null>) {
    const keys = Object.keys(options) as [K, ...K[]];
    return z
      .object({
        type: z.literal('choice'),
        choice: z.enum(keys),
        probabilities: z.record(z.enum(keys), z.number()),
        confidence: z.number(),
      })
      .meta({ 'x-typesafe': { type: 'choice', instructions, criteria: options } });
  },

  /** A rating against ordered levels: `score` is the probability-weighted level, between them if need be. */
  score(instructions: Rubric, levels: [Rubric, Rubric, ...Rubric[]]) {
    return z
      .object({
        type: z.literal('score'),
        score: z.number(),
        legend: z.record(z.string(), z.string()),
        probabilities: z.record(z.string(), z.number()),
        confidence: z.number(),
      })
      .meta({ 'x-typesafe': { type: 'score', instructions, criteria: levels } });
  },
};

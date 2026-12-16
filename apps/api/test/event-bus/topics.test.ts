import { describe, expect, test } from 'bun:test';
import { assertEventType, topicMatcher } from '../../src/event-bus/domain/bus-event.js';

describe('topic patterns', () => {
  // The cases RabbitMQ's own topic exchange documents, so the memory and
  // Postgres matchers route exactly as the broker would.
  const cases: [string, string, boolean][] = [
    ['run.completed', 'run.completed', true],
    ['run.*', 'run.completed', true],
    ['run.*', 'run', false],
    ['run.*', 'run.step.completed', false],
    ['run.#', 'run', true],
    ['run.#', 'run.step.completed', true],
    ['#', 'anything.at.all', true],
    ['#.failed', 'failed', true],
    ['#.failed', 'run.failed', true],
    ['#.failed', 'run.failed.again', false],
    ['*.failed', 'step.llm.failed', false],
    ['run.#.done', 'run.done', true],
    ['run.#.done', 'run.a.b.done', true],
    ['run.*', 'running.completed', false],
    ['stream-x.*', 'stream-x.y', true],
  ];

  for (const [pattern, type, expected] of cases) {
    test(`${pattern} ${expected ? 'matches' : 'does not match'} ${type}`, () => {
      expect(topicMatcher([pattern])(type)).toBe(expected);
    });
  }

  test('several topics are any of them', () => {
    const matches = topicMatcher(['run.completed', 'interrupt.*']);
    expect(matches('interrupt.opened')).toBe(true);
    expect(matches('run.completed')).toBe(true);
    expect(matches('run.failed')).toBe(false);
  });

  test('event types are plain words; wildcards belong to subscriptions', () => {
    expect(() => assertEventType('run.*')).toThrow();
    expect(() => assertEventType('Run.Done')).toThrow();
    expect(() => assertEventType('run..done')).toThrow();
    expect(() => assertEventType('run.done')).not.toThrow();
  });
});

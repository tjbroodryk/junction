import { describe, expect, test } from 'bun:test';
import { parsePlugins } from '../../src/plugins/domain/specs.js';

const context = (over: Record<string, unknown> = {}) => ({ kind: 'context', url: 'https://app.internal/junction/context', secret: 's3cret', ...over });

describe('a context plugin in the deployment config', () => {
  test('parses, with its secret kept apart from the spec a run carries', () => {
    const parsed = parsePlugins({ app: context({ timeoutMs: 500, onError: 'skip', cacheKey: 'include', send: { messages: { recent: 4 } } }) });
    expect(parsed.problems).toEqual([]);
    expect(parsed.plugins.app).toEqual({ kind: 'context', url: 'https://app.internal/junction/context', timeoutMs: 500, onError: 'skip', cacheKey: 'include', send: { messages: { recent: 4 } } });
    expect('secret' in (parsed.plugins.app as object)).toBe(false);
    expect(parsed.secrets).toEqual({ app: 's3cret' });
  });

  test('allows http on localhost and in-cluster hosts, and refuses it elsewhere', () => {
    expect(parsePlugins({ a: context({ url: 'http://localhost:4000/ctx' }) }).problems).toEqual([]);
    expect(parsePlugins({ a: context({ url: 'http://app.default.svc.cluster.local/ctx' }) }).problems).toEqual([]);
    expect(parsePlugins({ a: context({ url: 'http://app.example.com/ctx' }) }).problems[0]?.message).toContain('url');
    expect(parsePlugins({ a: context({ url: 'not a url' }) }).problems[0]?.message).toContain('url');
  });

  test('needs a secret, resolved unless the config is being checked without its secrets', () => {
    const reference = ['$', '{aws-sm:junction/ctx}'].join('');
    expect(parsePlugins({ a: context({ secret: undefined }) }).problems[0]?.message).toContain('secret');
    expect(parsePlugins({ a: context({ secret: reference }) }).problems[0]?.message).toContain('did not resolve');
    expect(parsePlugins({ a: context({ secret: reference }) }, '/plugins', { unresolved: true }).problems).toEqual([]);
  });

  test('refuses what it cannot act on', () => {
    const messages = (spec: Record<string, unknown>) => parsePlugins({ a: context(spec) }).problems.map((problem) => problem.message).join('; ');
    expect(messages({ timeoutMs: 50 })).toContain('timeoutMs');
    expect(messages({ onError: 'retry' })).toContain('onError');
    expect(messages({ cacheKey: 'always' })).toContain('cacheKey');
    expect(messages({ send: { messages: 'some' } })).toContain('send.messages');
    expect(messages({ send: { messages: { recent: 0 } } })).toContain('send.messages');
    expect(messages({ send: 'all' })).toContain('send');
  });
});

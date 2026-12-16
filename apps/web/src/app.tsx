import { useState, type CSSProperties } from 'react';
import { Button, Panel } from '@junction/ui';
import { ConversationView } from './conversation-view.js';

/**
 * The console.
 *
 * Worth being clear about what this is *not*: it is not how junction is
 * verified. Everything the product does is reachable over HTTP with the
 * service key, and `bun run e2e` proves it that way — there is no privileged
 * path a console can take that `curl` cannot. This exists so a human can watch
 * a turn happen, which is a different thing from a test.
 *
 * It is also the standing proof of the wire-compatibility claim: the
 * conversation view drives the API through the stock AI SDK transport, with no
 * junction client library anywhere.
 *
 * It holds the service key, which acts for every tenant: a console for
 * development, never one to serve to anybody else's browser.
 */
export function App() {
  const [apiKey, setApiKey] = useState(() => stored('junction.key') ?? '');
  const [tenant, setTenant] = useState(() => stored('junction.tenant') ?? 'local');
  const [chatId, setChatId] = useState(() => crypto.randomUUID());
  const ready = apiKey.length > 0 && tenant.trim().length > 0;

  return (
    <main
      style={{
        maxWidth: 900,
        margin: '0 auto',
        padding: 'var(--gap-lg)',
        display: 'flex',
        flexDirection: 'column',
        gap: 'var(--gap-lg)',
      }}
    >
      <header style={{ display: 'flex', alignItems: 'baseline', gap: 'var(--gap)' }}>
        <h1 style={{ margin: 0, fontSize: 20 }}>junction</h1>
        <span style={{ color: 'var(--ink-muted)' }}>durable agents</span>
      </header>

      <Panel title="Credentials">
        <div style={{ display: 'flex', gap: 'var(--gap)', alignItems: 'center' }}>
          <input
            value={apiKey}
            onChange={(event) => setApiKey(remember('junction.key', event.target.value))}
            placeholder="service key (JUNCTION_API_KEY)"
            spellCheck={false}
            style={{ ...FIELD, flex: 2 }}
          />
          <input
            value={tenant}
            onChange={(event) => setTenant(remember('junction.tenant', event.target.value))}
            placeholder="tenant"
            spellCheck={false}
            style={{ ...FIELD, flex: 1 }}
          />
          <Button tone="accent" disabled={!ready} onClick={() => setChatId(crypto.randomUUID())}>
            New conversation
          </Button>
        </div>
      </Panel>

      {ready && <ConversationView key={`${tenant}:${chatId}`} apiKey={apiKey} tenant={tenant.trim()} chatId={chatId} />}
    </main>
  );
}

const FIELD: CSSProperties = {
  minWidth: 0,
  font: 'inherit',
  fontFamily: 'var(--mono)',
  padding: '6px 10px',
  borderRadius: 'var(--radius-sm)',
  border: '1px solid var(--line)',
  background: 'var(--surface-sunk)',
  color: 'var(--ink)',
};

// A per-viewer convenience and nothing more: it never leaves this browser.
// A private window, or site data blocked, means typing them each time, which
// is a perfectly good fallback and not worth an error message.
function stored(name: string): string | null {
  try {
    return localStorage.getItem(name);
  } catch {
    return null;
  }
}

function remember(name: string, value: string): string {
  try {
    localStorage.setItem(name, value);
  } catch {
    // See `stored`.
  }
  return value;
}

import { useMemo, useState } from 'react';
import { useChat } from '@ai-sdk/react';
import { DefaultChatTransport, isStaticToolUIPart, lastAssistantMessageIsCompleteWithToolCalls, type UIMessage } from 'ai';
import { Button, Panel, StatusBadge } from '@junction/ui';
import { TENANT_HEADER, type VercelChatBody } from '@junction/shared/v1';

interface Props {
  apiKey: string;
  /** Sent as `Junction-Tenant`; the first request naming it creates it. */
  tenant: string;
  /** `useChat`'s chat id; junction keeps the conversation under it. */
  chatId: string;
}

/**
 * The agent the console talks to: a synthetic model that reads a file on its
 * first turn and answers on the next, with `read_file` left to the browser.
 */
const AGENT: VercelChatBody['agent'] = {
  name: 'console',
  model: 'synthetic-fast',
  tools: [
    {
      type: 'direct',
      name: 'read_file',
      description: 'Reads a file the caller has access to.',
      inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    },
  ],
  settings: { providerOptions: { synthetic: { turns: [{ toolCalls: [{ toolName: 'read_file', input: { path: 'src/main.ts' } }], finishReason: 'tool-calls' }, {}] } } },
};

/**
 * A conversation, driven through the **stock** AI SDK transport.
 *
 * There is no junction client library: `DefaultChatTransport` posts to
 * `/v1/vercel/chat` with the agent alongside the messages, and reads the UI
 * message stream. The tool call arrives as an ordinary `tool-*` part in
 * `input-available`, `addToolOutput` answers it, and `useChat` posts again to
 * carry the same run on.
 */
export function ConversationView({ apiKey, tenant, chatId }: Props) {
  const [draft, setDraft] = useState('');
  const transport = useMemo(
    () =>
      new DefaultChatTransport<UIMessage>({
        api: '/v1/vercel/chat',
        headers: { authorization: `Bearer ${apiKey}`, [TENANT_HEADER]: tenant },
        body: { agent: AGENT },
      }),
    [apiKey, tenant],
  );
  const { messages, sendMessage, status, error, addToolOutput } = useChat({
    id: chatId,
    transport,
    sendAutomaticallyWhen: lastAssistantMessageIsCompleteWithToolCalls,
  });

  return (
    <Panel
      title={`Conversation ${chatId.slice(0, 8)}…`}
      actions={<StatusBadge status={status === 'streaming' || status === 'submitted' ? 'running' : 'idle'} />}
      scroll
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--gap)' }}>
        {messages.map((message) => (
          <article key={message.id}>
            <strong style={{ color: 'var(--ink-muted)', fontSize: 12 }}>{message.role}</strong>
            {message.parts.map((part, index) => {
              // Parts only ever append while a message streams — they are
              // never reordered or spliced — so the index is a stable identity
              // here in a way it is not for a general list.
              const key = `${message.id}:${index}`;

              if (part.type === 'text') {
                return (
                  <p key={key} style={{ margin: '4px 0', whiteSpace: 'pre-wrap' }}>
                    {part.text}
                  </p>
                );
              }

              // A tool call in `input-available` is junction's interrupt, in
              // the SDK's own vocabulary. Nothing here knows that; it is just
              // a tool part that has input and no output yet.
              if (isStaticToolUIPart(part)) {
                const tool = part;
                return (
                  <div
                    key={tool.toolCallId || key}
                    style={{
                      border: '1px solid var(--line)',
                      borderRadius: 'var(--radius-sm)',
                      padding: 10,
                      margin: '4px 0',
                      background: 'var(--surface-sunk)',
                      overflowX: 'auto',
                    }}
                  >
                    <code style={{ fontFamily: 'var(--mono)', fontSize: 12 }}>
                      {part.type} · {tool.state}
                    </code>
                    {tool.state === 'input-available' && (
                      <div style={{ marginTop: 8 }}>
                        <Button
                          onClick={() =>
                            void addToolOutput({
                              state: 'output-available',
                              tool: part.type.replace(/^tool-/, ''),
                              toolCallId: tool.toolCallId,
                              output: { ok: true, ranBy: 'the console' },
                            })
                          }
                        >
                          Run it and post the result
                        </Button>
                      </div>
                    )}
                  </div>
                );
              }

              return null;
            })}
          </article>
        ))}
      </div>

      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (draft.trim().length === 0) return;
          void sendMessage({ text: draft });
          setDraft('');
        }}
        style={{ display: 'flex', gap: 'var(--gap)', marginTop: 'var(--gap-lg)' }}
      >
        <input
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          placeholder="Say something"
          style={{
            flex: 1,
            minWidth: 0,
            font: 'inherit',
            padding: '6px 10px',
            borderRadius: 'var(--radius-sm)',
            border: '1px solid var(--line)',
            background: 'var(--surface-sunk)',
            color: 'var(--ink)',
          }}
        />
        <Button tone="accent" type="submit">
          Send
        </Button>
      </form>
      {error && <p style={{ color: 'var(--danger)' }}>{error.message}</p>}
    </Panel>
  );
}

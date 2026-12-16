import type { Response } from 'express';

/**
 * Writes events as SSE: one `data:` line each, with an `id:`. By default as
 * the AI SDK's UI message stream, with its header, so `DefaultChatTransport`
 * accepts it without configuration; `uiMessageStream: false` for a stream of
 * junction's own events.
 */
export async function writeSse(
  res: Response,
  events: AsyncIterable<{ id: string; chunk: unknown }>,
  options: { uiMessageStream?: boolean } = {},
): Promise<void> {
  res.status(200);
  res.setHeader('content-type', 'text/event-stream');
  res.setHeader('cache-control', 'no-cache, no-transform');
  res.setHeader('connection', 'keep-alive');
  if (options.uiMessageStream !== false) res.setHeader('x-vercel-ai-ui-message-stream', 'v1');
  res.setHeader('x-accel-buffering', 'no');
  res.flushHeaders();

  const keepalive = setInterval(() => {
    if (!res.writableEnded) res.write(': keepalive\n\n');
  }, 15_000);

  try {
    for await (const event of events) {
      if (res.destroyed || res.writableEnded) break;
      res.write(`id: ${event.id}\ndata: ${JSON.stringify(event.chunk)}\n\n`);
    }
    if (!res.writableEnded) res.write('data: [DONE]\n\n');
  } finally {
    clearInterval(keepalive);
    if (!res.writableEnded) res.end();
  }
}

/**
 * An abort signal tied to the client going away. On the response, not the
 * request: a request can report itself closed once its body has been read
 * (Bun's does), which says nothing about the connection.
 */
export function clientSignal(res: Response): AbortSignal {
  const controller = new AbortController();
  res.on('close', () => controller.abort());
  return controller.signal;
}

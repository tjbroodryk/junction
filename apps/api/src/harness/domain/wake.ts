/** What a wake asks for: an advance of a run, or a drain of a resource key. Every scheduler carries this. */
export type WakeTarget = { kind: 'advance'; runId: string } | { kind: 'drain'; resourceKey: string };

/**
 * What a pushed wake carries to `/v1/internal/wake`, whatever carried it:
 * an HTTP request, a Knative event's data, a Lambda async payload, a Cloud
 * Tasks body. The token is here as well as in a header because a Lambda
 * payload has no headers, and Cloud Tasks and Cloud Run use `Authorization`
 * for their own tokens. `sweep` has no target: any pod can run it, and a
 * lease makes it one at a time.
 */
export type WakeMessage = (WakeTarget & { wakeId?: string; token?: string }) | { kind: 'sweep'; token?: string };

/** A message from a request body: plain JSON, or a structured-mode CloudEvent with it as `data`. */
export function parseWakeMessage(body: unknown): WakeMessage | null {
  if (!body || typeof body !== 'object') return null;
  const record = body as Record<string, unknown>;
  const message = (record.specversion && record.data && typeof record.data === 'object' ? record.data : record) as Record<string, unknown>;
  const token = typeof message.token === 'string' ? message.token : undefined;
  const wakeId = typeof message.wakeId === 'string' ? message.wakeId : undefined;
  if (message.kind === 'advance' && typeof message.runId === 'string') return { kind: 'advance', runId: message.runId, wakeId, token };
  if (message.kind === 'drain' && typeof message.resourceKey === 'string') return { kind: 'drain', resourceKey: message.resourceKey, wakeId, token };
  if (message.kind === 'sweep') return { kind: 'sweep', token };
  return null;
}

import type { CredentialLookupAnswer, CredentialLookupRequest } from '@junction/shared/v1';
import { verifyCallbackRequest } from './context.js';

export interface CredentialLookupHandlerOptions {
  /** The lookup's secret, as the deployment config has it. */
  secret: string;
  /** The key for this tenant's credential, or null when it has none (junction's call then fails as for a missing key). */
  resolve: (request: CredentialLookupRequest) => CredentialLookupAnswer | null | undefined | Promise<CredentialLookupAnswer | null | undefined>;
  toleranceSec?: number;
  now?: () => number;
}

/**
 * A credential lookup's endpoint as a fetch-style handler, for Hono, Next,
 * Bun and the like; Express needs the raw body read before this sees it.
 * Verifies the signature (401), parses the request (400), asks `resolve`,
 * and answers 200 with the key or 404 with none. The key never reaches a
 * log here: an error answer carries no part of it.
 */
export function credentialLookupHandler(options: CredentialLookupHandlerOptions): (request: Request) => Promise<Response> {
  return async (request) => {
    const rawBody = await request.text();
    const verify = { ...(options.toleranceSec !== undefined ? { toleranceSec: options.toleranceSec } : {}), ...(options.now ? { now: options.now } : {}) };
    if (!verifyCallbackRequest(options.secret, request.headers, rawBody, verify)) return json(401, { error: 'the signature does not verify' });
    let parsed: CredentialLookupRequest;
    try {
      parsed = JSON.parse(rawBody) as CredentialLookupRequest;
    } catch {
      return json(400, { error: 'the body is not JSON' });
    }
    const answer = await options.resolve(parsed);
    if (!answer) return json(404, { error: 'no key for this credential' });
    if (typeof answer.apiKey !== 'string' || answer.apiKey === '') return json(500, { error: 'the answer has no apiKey' });
    return json(200, answer);
  };
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

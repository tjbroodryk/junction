import { createHmac } from 'node:crypto';

/**
 * The `x-junction-signature` header on a request junction makes to a
 * caller's endpoint (a context plugin, a credential lookup):
 * `t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">`. The SDK's
 * `verifyCallbackRequest` checks it.
 */
export function callbackSignature(secret: string, body: string, nowMs: number): string {
  const t = Math.floor(nowMs / 1_000);
  return `t=${t},v1=${signCallback(secret, t, body)}`;
}

/** `v1` of the signature: HMAC-SHA256 of `<t>.<body>` with the endpoint's secret, hex. */
export function signCallback(secret: string, t: number, body: string): string {
  return createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
}

import {
  TENANT_HEADER,
  type ConversationDetail,
  type PutPolicyBody,
  type PutTenantBody,
  type RateLimitPolicy,
  type Tenant,
  type VercelChatBody,
} from '@junction/shared/v1';

/**
 * The whole product, over HTTP, with the service key, and for one tenant
 * once `as` names it.
 *
 * There is deliberately no junction client library — this file is a thin
 * `fetch` wrapper the harness owns, and that is the point: if the harness
 * needed privileged access, or a shared package, or anything a customer could
 * not write themselves in an afternoon, then the claim that everything is
 * reachable through the public API would be false.
 */
export class LoadgenClient {
  constructor(
    readonly baseUrl: string,
    private readonly token: string,
    /** Sent as `Junction-Tenant`. Null: the install's own routes, which refuse one. */
    readonly tenant: string | null = null,
  ) {}

  /** The same key, for a tenant: the first request naming it creates it. */
  as(tenant: string): LoadgenClient {
    return new LoadgenClient(this.baseUrl, this.token, tenant);
  }

  // ── the install (no tenant) ─────────────────────────────────────────────

  putTenant(tenantId: string, body: PutTenantBody): Promise<Tenant> {
    return this.json('PUT', `/v1/tenants/${encodeURIComponent(tenantId)}`, body);
  }

  /** A tenant's own policy, over the install's defaults, written under its header. */
  writePolicy(tenantId: string, body: PutPolicyBody): Promise<RateLimitPolicy> {
    return this.as(tenantId).json('PUT', '/v1/policies', body);
  }

  /** A request as given, with the key unless `key` overrides it, for checking what the API refuses. */
  raw(method: string, path: string, options: { key?: string; tenant?: string | null } = {}): Promise<Response> {
    const tenant = options.tenant === undefined ? this.tenant : options.tenant;
    return fetch(`${this.baseUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${options.key ?? this.token}`, ...(tenant ? { [TENANT_HEADER]: tenant } : {}) },
    });
  }

  // ── a tenant's own ──────────────────────────────────────────────────────

  resolvePolicy(resourceKey: string) {
    return this.json('GET', `/v1/policies/resolve?key=${encodeURIComponent(resourceKey)}`);
  }

  usage() {
    return this.json('GET', '/v1/usage');
  }

  // ── conversations ───────────────────────────────────────────────────────

  conversation(conversationId: string): Promise<ConversationDetail> {
    return this.json('GET', `/v1/conversations/${conversationId}`);
  }

  cancel(conversationId: string) {
    return this.json('POST', `/v1/conversations/${conversationId}/cancel`, {});
  }

  /**
   * Posts to the AI SDK endpoint, as `DefaultChatTransport` would, and hands
   * back the raw streaming response.
   *
   * Raw rather than parsed, because the harness pipes these bytes into the AI
   * SDK's own `readUIMessageStream` — which is what makes it a second,
   * independent check of the wire-compatibility claim rather than a check of
   * our own parser against our own writer.
   */
  async chat(body: VercelChatBody): Promise<Response> {
    return fetch(`${this.baseUrl}/v1/vercel/chat`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'text/event-stream',
        ...this.auth(),
      },
      body: JSON.stringify(body),
    });
  }

  /** The scrape endpoint, read at the start and end of a run. */
  async metrics(metricsUrl: string): Promise<string> {
    // Optional: a deployment whose scrape endpoint is unreachable from here
    // still gets its client-side numbers.
    try {
      const response = await fetch(metricsUrl);
      return response.ok ? response.text() : '';
    } catch {
      return '';
    }
  }

  /** The key and, for a tenant's client, its tenant: what every call but `raw` sends. */
  auth(): Record<string, string> {
    return { authorization: `Bearer ${this.token}`, ...(this.tenant ? { [TENANT_HEADER]: this.tenant } : {}) };
  }

  private async json<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...this.auth() },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

    if (!response.ok) {
      // The body carries the stable `error` code and the prose. Both, because
      // a harness failure that says only "500" is a failure somebody has to
      // reproduce by hand before they can start.
      throw new Error(
        `${method} ${path} → ${response.status}: ${(await response.text()).slice(0, 400)}`,
      );
    }

    const text = await response.text();
    return (text.length === 0 ? undefined : JSON.parse(text)) as T;
  }
}

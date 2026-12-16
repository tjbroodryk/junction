import { createHash } from 'node:crypto';
import type { ScheduledWake, WakeSender } from '../../application/wake-dispatcher.js';
import type { WakeMessage } from '../../domain/wake.js';

export interface CloudTasksWakeSenderOptions {
  /** `projects/<project>/locations/<location>/queues/<queue>`. */
  queue: string;
  /** A pod's `/v1/internal/wake`, which each task POSTs to. */
  targetUrl: string;
  /** A service account the task signs an OIDC token as, for a Cloud Run service that requires one. */
  serviceAccount: string | null;
  token: string | null;
  /** An access token for the Cloud Tasks API. The metadata server's, by default. */
  accessToken?: () => Promise<string>;
  fetch?: typeof fetch;
}

const API = 'https://cloudtasks.googleapis.com/v2';

/**
 * Wakes as Cloud Tasks HTTP tasks. A task has a schedule time, so Cloud
 * Tasks holds a delayed wake itself and there is nothing to dispatch; a
 * task named after its dedupe key is created once.
 */
export class CloudTasksWakeSender implements WakeSender {
  readonly name: string;
  readonly queues = true;
  readonly holdsDelays = true;
  private cached: { token: string; until: number } | null = null;

  constructor(private readonly options: CloudTasksWakeSenderOptions) {
    this.name = `cloud-tasks ${options.queue}`;
  }

  async send(wake: ScheduledWake): Promise<void> {
    const message: WakeMessage = {
      ...(wake.target.kind === 'advance' ? { kind: 'advance' as const, runId: wake.target.runId } : { kind: 'drain' as const, resourceKey: wake.target.resourceKey }),
      wakeId: wake.id,
      ...(this.options.token ? { token: this.options.token } : {}),
    };
    const task = {
      ...(wake.dedupeKey ? { name: `${this.options.queue}/tasks/${createHash('sha256').update(wake.dedupeKey).digest('hex')}` } : {}),
      scheduleTime: wake.dueAt.toISOString(),
      httpRequest: {
        url: this.options.targetUrl,
        httpMethod: 'POST',
        headers: { 'content-type': 'application/json' },
        body: Buffer.from(JSON.stringify(message)).toString('base64'),
        ...(this.options.serviceAccount ? { oidcToken: { serviceAccountEmail: this.options.serviceAccount } } : {}),
      },
    };
    const response = await (this.options.fetch ?? fetch)(`${API}/${this.options.queue}/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${await this.accessToken()}` },
      body: JSON.stringify({ task }),
      signal: AbortSignal.timeout(10_000),
    });
    // 409: a task of that name exists, which is the dedupe doing its job.
    if (!response.ok && response.status !== 409) throw new Error(`Cloud Tasks answered ${response.status}: ${(await response.text()).slice(0, 300)}`);
  }

  private async accessToken(): Promise<string> {
    if (this.options.accessToken) return this.options.accessToken();
    if (this.cached && this.cached.until > Date.now()) return this.cached.token;
    const response = await (this.options.fetch ?? fetch)('http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token', {
      headers: { 'metadata-flavor': 'Google' },
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) throw new Error(`the metadata server answered ${response.status}`);
    const body = (await response.json()) as { access_token: string; expires_in: number };
    this.cached = { token: body.access_token, until: Date.now() + (body.expires_in - 60) * 1_000 };
    return body.access_token;
  }
}

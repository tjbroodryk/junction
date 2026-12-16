import type { ScheduledWake, WakeSender } from '../../application/wake-dispatcher.js';
import type { WakeMessage } from '../../domain/wake.js';

export interface HttpWakeSenderOptions {
  url: string;
  /**
   * `queue`: the URL accepts the wake and delivers it later (a Knative
   * broker, a queue's HTTP front), so a send is quick. `direct`: the URL is a
   * pod's `/v1/internal/wake`, and a send lasts as long as the work.
   */
  delivery: 'queue' | 'direct';
  token: string | null;
  fetch?: typeof fetch;
}

/**
 * A wake as an HTTP POST, the body a `WakeMessage`. Sent as a binary-mode
 * CloudEvent too (`ce-*` headers), so a Knative broker takes it as it is and
 * a Trigger delivers it to a pod with the same body.
 */
export class HttpWakeSender implements WakeSender {
  readonly name: string;
  readonly queues: boolean;
  readonly holdsDelays = false;

  constructor(private readonly options: HttpWakeSenderOptions) {
    this.queues = options.delivery === 'queue';
    this.name = `http ${options.delivery} ${options.url}`;
  }

  async send(wake: ScheduledWake): Promise<void> {
    // The token rides in the body too: a broker passes `ce-*` headers on to
    // the Trigger's subscriber but not ours.
    const message: WakeMessage = {
      ...(wake.target.kind === 'advance' ? { kind: 'advance' as const, runId: wake.target.runId } : { kind: 'drain' as const, resourceKey: wake.target.resourceKey }),
      wakeId: wake.id,
      ...(this.options.token ? { token: this.options.token } : {}),
    };
    const response = await (this.options.fetch ?? fetch)(this.options.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'ce-specversion': '1.0',
        'ce-id': `wake-${wake.id}-${wake.attempts}`,
        'ce-source': 'junction',
        'ce-type': `dev.junction.${wake.target.kind}`,
        ...(this.options.token ? { 'x-junction-token': this.options.token } : {}),
      },
      body: JSON.stringify(message),
      // A queue answers at once; a pod takes as long as an advance, which the deadline bounds.
      signal: AbortSignal.timeout(this.queues ? 10_000 : 16 * 60_000),
    });
    if (!response.ok) throw new Error(`${this.options.url} answered ${response.status}`);
  }
}

import type {
  Frame as WireFrame,
  Interrupt as WireInterrupt,
  Run as WireRun,
  RunDetail,
  RunGroupSummary,
  StartRunBody,
} from '@junction/shared/v1';
import { RUN_PRIORITY, TENANT_HEADER } from '@junction/shared/v1';
import { resolverFrom } from './resolve.js';
import { bool, fail, json, num, str, type Parsed } from './args.js';
import { definitionFrom } from './definitions.js';
import { bold, dim, frameLine, green, interruptLine, print, runLine, statusColour, yellow } from './render.js';

/**
 * The service over HTTP, with the service key, for one tenant. The same
 * calls a customer would make, which is the point of testing through it.
 */
export class Client {
  constructor(
    readonly baseUrl: string,
    private readonly token: string,
    private readonly tenant: string,
  ) {}

  static fromEnv(): Client {
    const baseUrl = (process.env.JUNCTION_URL ?? 'http://localhost:3002').replace(/\/+$/, '');
    const token = process.env.JUNCTION_API_KEY;
    if (!token) fail('Set JUNCTION_API_KEY, the service key.');
    // A tenant is created by the first request that names it, so any label will do.
    return new Client(baseUrl, token, process.env.JUNCTION_TENANT?.trim() || 'cli');
  }

  startRun(body: StartRunBody): Promise<RunDetail> {
    return this.json('POST', '/v1/runs', body);
  }
  run(id: string): Promise<RunDetail> {
    return this.json('GET', `/v1/runs/${id}`);
  }
  runs(filter: { status?: string; process?: string; kind?: string }): Promise<WireRun[]> {
    const query = new URLSearchParams(Object.entries(filter).filter((entry): entry is [string, string] => entry[1] !== undefined)).toString();
    return this.json('GET', `/v1/runs${query ? `?${query}` : ''}`);
  }
  frames(id: string): Promise<WireFrame[]> {
    return this.json('GET', `/v1/runs/${id}/frames`);
  }
  children(id: string): Promise<WireRun[]> {
    return this.json('GET', `/v1/runs/${id}/children`);
  }
  interrupts(id: string): Promise<WireInterrupt[]> {
    return this.json('GET', `/v1/runs/${id}/interrupts`);
  }
  resolve(id: string, resolution: Record<string, unknown>): Promise<{ interrupt: WireInterrupt; applied: boolean }> {
    return this.json('POST', `/v1/interrupts/${id}/resolve`, { resolution, resolvedBy: 'junction-cli' });
  }
  cancel(id: string, reason: string): Promise<WireRun> {
    return this.json('POST', `/v1/runs/${id}/cancel`, { reason });
  }
  replay(id: string, fromSeq: number): Promise<RunDetail> {
    return this.json('POST', `/v1/runs/${id}/replay`, { fromSeq });
  }
  group(key: string): Promise<RunGroupSummary> {
    return this.json('GET', `/v1/run-groups/${encodeURIComponent(key)}`);
  }
  closeGroup(key: string): Promise<RunGroupSummary> {
    return this.json('POST', `/v1/run-groups/${encodeURIComponent(key)}/close`);
  }
  emit(event: string, payload: Record<string, unknown>): Promise<{ delivered: number }> {
    return this.json('POST', '/v1/events', { event, payload });
  }

  async stream(id: string, lastEventId?: string): Promise<Response> {
    return fetch(`${this.baseUrl}/v1/runs/${id}/stream`, {
      headers: { accept: 'text/event-stream', authorization: `Bearer ${this.token}`, [TENANT_HEADER]: this.tenant, ...(lastEventId ? { 'last-event-id': lastEventId } : {}) },
    });
  }

  private async json<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.token}`, [TENANT_HEADER]: this.tenant },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    if (!response.ok) fail(`${method} ${path} → ${response.status}: ${text.slice(0, 500)}`);
    return (text.length === 0 ? undefined : JSON.parse(text)) as T;
  }
}

export async function start(kind: string, parsed: Parsed): Promise<void> {
  const client = Client.fromEnv();
  const definition = await definitionFrom(kind, parsed);
  const input = await json<unknown>(parsed.flags, 'input', kind === 'workflow' ? { channel: 'web', text: 'My order never arrived.' } : { prompt: str(parsed.flags, 'prompt', 'Read the README and tell me what this is.') });
  const run = await client.startRun({
    definition,
    input,
    groupKey: str(parsed.flags, 'group-key'),
    idempotencyKey: str(parsed.flags, 'idempotency-key'),
    priority: RUN_PRIORITY.max,
  });
  print(runLine(run));
  if (bool(parsed.flags, 'detach')) return;
  await watch(run.id, parsed, client);
}

/**
 * Follows a run, resolving what it asks for, until it ends.
 *
 * Polls rather than streams on purpose: it reads the same `GET` endpoints a
 * dashboard would, so what it prints is what any client could see.
 */
export async function watch(runId: string, parsed: Parsed, client = Client.fromEnv()): Promise<void> {
  const resolver = await resolverFrom(parsed);
  const everyMs = num(parsed.flags, 'poll-ms', 400);
  const seenFrames = new Map<string, string>();
  const seenInterrupts = new Map<string, string>();
  let lastStatus = '';

  for (;;) {
    const run = await client.run(runId);
    if (run.status !== lastStatus) {
      print(`${dim(stamp())} ${runLine(run)}`);
      lastStatus = run.status;
    }
    for (const frame of await client.frames(runId)) {
      const sig = `${frame.status}:${frame.attempt}`;
      if (seenFrames.get(frame.id) !== sig) {
        seenFrames.set(frame.id, sig);
        print(`${dim(stamp())} ${frameLine(frame)}`);
      }
    }
    const open = await client.interrupts(runId);
    for (const interrupt of open) {
      if (seenInterrupts.get(interrupt.id) !== interrupt.status) {
        seenInterrupts.set(interrupt.id, interrupt.status);
        print(`${dim(stamp())} ${yellow('needs')} ${interruptLine(interrupt).trim()}`);
      }
    }
    if (['completed', 'failed', 'cancelled'].includes(run.status)) {
      print();
      print(`${bold('result')} ${statusColour(run.status)}`);
      if (run.output !== null && run.output !== undefined) print(dim(JSON.stringify(run.output, null, 2)));
      if (run.error) print(`${bold('error')} ${run.error.kind}: ${run.error.message}`);
      process.exit(run.status === 'completed' ? 0 : 1);
    }

    if (!bool(parsed.flags, 'no-resolve')) {
      for (const interrupt of open) {
        const resolution = await resolver.resolve(interrupt);
        if (!resolution) continue;
        const { applied } = await client.resolve(interrupt.id, resolution);
        print(`${dim(stamp())} ${green(applied ? 'resolved' : 'already resolved')} ${interrupt.kind} ${dim(interrupt.id)}`);
      }
    }
    await new Promise((resolve) => setTimeout(resolve, everyMs));
  }
}

export async function list(parsed: Parsed): Promise<void> {
  const client = Client.fromEnv();
  const runs = await client.runs({ status: str(parsed.flags, 'status'), process: str(parsed.flags, 'process'), kind: str(parsed.flags, 'kind') });
  for (const run of runs) print(runLine(run));
}

export async function show(runId: string): Promise<void> {
  const client = Client.fromEnv();
  const run = await client.run(runId);
  print(runLine(run));
  print(dim(JSON.stringify(run.definition, null, 2)));
  print(bold('frames'));
  for (const frame of await client.frames(runId)) print(frameLine(frame));
  const children = await client.children(runId);
  if (children.length > 0) {
    print(bold('children'));
    for (const child of children) print(`  ${runLine(child)}`);
  }
  print(bold('open interrupts'));
  for (const interrupt of await client.interrupts(runId)) print(interruptLine(interrupt));
}

export async function resolve(interruptId: string, parsed: Parsed): Promise<void> {
  const client = Client.fromEnv();
  const resolution = await json<Record<string, unknown> | null>(parsed.flags, 'json', null);
  const body =
    resolution ??
    (bool(parsed.flags, 'approve')
      ? { approved: true }
      : bool(parsed.flags, 'deny')
        ? { approved: false, reason: str(parsed.flags, 'reason', 'denied by the cli') }
        : { outcome: 'success', output: await json<unknown>(parsed.flags, 'output', { ok: true }) });
  const { interrupt, applied } = await client.resolve(interruptId, body);
  print(`${applied ? green('applied') : yellow('ignored (already resolved)')} ${interruptLine(interrupt).trim()}`);
}

export async function cancel(runId: string, parsed: Parsed): Promise<void> {
  const client = Client.fromEnv();
  print(runLine(await client.cancel(runId, str(parsed.flags, 'reason', 'cancelled by the cli') as string)));
}

export async function replay(runId: string, parsed: Parsed): Promise<void> {
  const client = Client.fromEnv();
  const run = await client.replay(runId, num(parsed.flags, 'from', 1));
  print(runLine(run));
  if (!bool(parsed.flags, 'detach')) await watch(run.id, parsed, client);
}

export async function group(key: string, parsed: Parsed): Promise<void> {
  const client = Client.fromEnv();
  const summary = bool(parsed.flags, 'close') ? await client.closeGroup(key) : await client.group(key);
  print(JSON.stringify(summary, null, 2));
}

export async function emit(event: string, parsed: Parsed): Promise<void> {
  const client = Client.fromEnv();
  const result = await client.emit(event, await json<Record<string, unknown>>(parsed.flags, 'payload', {}));
  print(`${green('delivered')} to ${result.delivered} wait_event node(s)`);
}

/** Prints the model's text as it streams, through the same SSE a browser reads. */
export async function stream(runId: string, parsed: Parsed): Promise<void> {
  const client = Client.fromEnv();
  const response = await client.stream(runId, str(parsed.flags, 'last-event-id'));
  if (!response.ok || !response.body) fail(`stream → ${response.status}`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    for (;;) {
      const boundary = buffer.indexOf('\n\n');
      if (boundary === -1) break;
      const frame = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      const data = frame.split('\n').find((line) => line.startsWith('data:'))?.slice(5).trim();
      if (!data || data === '[DONE]') continue;
      const chunk = JSON.parse(data) as { type: string; delta?: string; toolName?: string; input?: unknown; finishReason?: string };
      if (chunk.type === 'text-delta') process.stdout.write(chunk.delta ?? '');
      else if (chunk.type === 'tool-input-available') print(`\n${yellow('tool call')} ${chunk.toolName} ${dim(JSON.stringify(chunk.input))}`);
      else if (chunk.type === 'finish') print(`\n${dim(`finish: ${chunk.finishReason ?? ''}`)}`);
    }
  }
}

function stamp(): string {
  return new Date().toISOString().slice(11, 23);
}

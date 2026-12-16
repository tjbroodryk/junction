import { createHmac, timingSafeEqual } from 'node:crypto';
import type { DirectToolDefinition, TurnContext, TurnContextRequest, UIMessage } from '@junction/shared/v1';
import { turnContextProblems } from '@junction/workflow';
import type { ToolSpec } from './tools.js';

/** How far from the caller's clock a request's `t` may be. */
const TOLERANCE_SEC = 300;

/** `v1` of the callback signature: HMAC-SHA256 of `<t>.<body>` with the plugin's secret, hex. */
export function signCallbackBody(secret: string, t: number, body: string): string {
  return createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
}

type HeadersLike = Headers | Record<string, string | string[] | undefined>;

function header(headers: HeadersLike, name: string): string | undefined {
  if (typeof (headers as Headers).get === 'function') return (headers as Headers).get(name) ?? undefined;
  const record = headers as Record<string, string | string[] | undefined>;
  const key = Object.keys(record).find((candidate) => candidate.toLowerCase() === name);
  const value = key === undefined ? undefined : record[key];
  return Array.isArray(value) ? value[0] : value;
}

/**
 * Whether a request is junction's. `x-junction-signature` is
 * `t=<unix seconds>,v1=<hex>`; `t` must be within `toleranceSec` of now
 * (300), and the HMAC must match the body exactly as it arrived, before any
 * parsing. Compared in constant time.
 */
export function verifyCallbackRequest(
  secret: string,
  headers: HeadersLike,
  rawBody: string,
  options: { now?: () => number; toleranceSec?: number } = {},
): boolean {
  const signature = header(headers, 'x-junction-signature');
  if (!signature) return false;
  const fields = new Map<string, string>();
  for (const part of signature.split(',')) {
    const at = part.indexOf('=');
    if (at > 0) fields.set(part.slice(0, at).trim(), part.slice(at + 1).trim());
  }
  const t = Number(fields.get('t'));
  const given = fields.get('v1');
  if (!Number.isFinite(t) || !given) return false;
  const now = Math.floor((options.now ? options.now() : Date.now()) / 1_000);
  if (Math.abs(now - t) > (options.toleranceSec ?? TOLERANCE_SEC)) return false;
  const expected = Buffer.from(signCallbackBody(secret, t, rawBody), 'hex');
  const actual = Buffer.from(given, 'hex');
  return actual.length > 0 && expected.length === actual.length && timingSafeEqual(expected, actual);
}

/**
 * Instructions and the tools that go with them, for a context endpoint to
 * offer a turn. The agent carries the tools' handlers (`agent({ skills })`);
 * the endpoint decides, per turn, which skills the turn gets.
 */
export interface Skill {
  readonly name: string;
  readonly instructions: string;
  readonly facts?: readonly string[];
  /** The tools, with their handlers. */
  readonly tools: readonly ToolSpec<unknown, unknown>[];
  /** The instructions as a `before` message. */
  message(): UIMessage;
  /** The tools as a context answer offers them. */
  definitions(): DirectToolDefinition[];
}

export function skill(options: { name: string; instructions: string; facts?: readonly string[]; tools?: ToolSpec<unknown, unknown>[] }): Skill {
  const tools = options.tools ?? [];
  const direct = tools.map((tool) => tool.definition).filter((definition): definition is DirectToolDefinition => definition.type === 'direct');
  if (direct.length !== tools.length) throw new Error(`skill "${options.name}": a skill's tools are direct tools; a sub-agent goes on the agent`);
  const text = [`# Skill: ${options.name}`, '', options.instructions.trim()];
  if (options.facts?.length) text.push('', 'Facts:', ...options.facts.map((fact) => `- ${fact}`));
  return {
    name: options.name,
    instructions: options.instructions,
    ...(options.facts ? { facts: options.facts } : {}),
    tools,
    message: () => ({ id: `skill_${options.name}`, role: 'user', parts: [{ type: 'text', text: text.join('\n') }] }),
    definitions: () => direct,
  };
}

export interface ContextHandlerOptions {
  /** The plugin's secret, as the deployment config has it. */
  secret: string;
  /** What this turn is sent. Nothing, or `{}`, is a turn with no block. */
  resolve: (request: TurnContextRequest) => TurnContext | undefined | Promise<TurnContext | undefined>;
  toleranceSec?: number;
  now?: () => number;
}

/**
 * A context plugin's endpoint as a fetch-style handler, for Hono, Next, Bun
 * and the like; Express needs the raw body read before this sees it.
 * Verifies the signature (401), parses the request (400), asks `resolve`,
 * and checks the answer is a `TurnContext` before it goes back (500), so a
 * mistake fails here rather than as a terminal error on the turn.
 */
export function contextHandler(options: ContextHandlerOptions): (request: Request) => Promise<Response> {
  return async (request) => {
    const rawBody = await request.text();
    const verify = { ...(options.toleranceSec !== undefined ? { toleranceSec: options.toleranceSec } : {}), ...(options.now ? { now: options.now } : {}) };
    if (!verifyCallbackRequest(options.secret, request.headers, rawBody, verify)) return json(401, { error: 'the signature does not verify' });
    let parsed: TurnContextRequest;
    try {
      parsed = JSON.parse(rawBody) as TurnContextRequest;
    } catch {
      return json(400, { error: 'the body is not JSON' });
    }
    const answer = (await options.resolve(parsed)) ?? {};
    const problems = turnContextProblems(answer, '', { tools: true });
    if (problems.length > 0) return json(500, { error: 'the answer is not a TurnContext', problems });
    return json(200, answer);
  };
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

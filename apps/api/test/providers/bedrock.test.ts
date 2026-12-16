import { afterEach, describe, expect, test } from 'bun:test';
import { createAmazonBedrock } from '@ai-sdk/amazon-bedrock';
import type { ModelInfo } from '@junction/shared/v1';
import { generateText } from 'ai';
import { REFRESH_BEFORE_EXPIRY_MS, bedrockIdentity, bedrockPack, bedrockSettings, reusedUntilExpiry } from '../../src/providers/bedrock.pack.js';
import type { ResolvedCredential } from '../../src/providers/provider-pack.js';

const ENV = ['AWS_BEARER_TOKEN_BEDROCK', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY'] as const;
const saved = Object.fromEntries(ENV.map((name) => [name, process.env[name]]));
afterEach(() => {
  for (const name of ENV) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
});

/** Bedrock's Converse endpoint, recording what it was sent. */
function stubConverse() {
  const sent: { url: string; headers: Headers }[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    sent.push({ url: String(url), headers: new Headers(init.headers) });
    return Response.json({
      output: { message: { role: 'assistant', content: [{ text: 'hello from bedrock' }] } },
      stopReason: 'end_turn',
      usage: { inputTokens: 7, outputTokens: 4, totalTokens: 11 },
    });
  }) as unknown as typeof globalThis.fetch;
  return { fetch, sent };
}

const call = async (credential: ResolvedCredential) => {
  const { fetch, sent } = stubConverse();
  const model = createAmazonBedrock(bedrockSettings(credential, fetch))('anthropic.claude-sonnet-5-5');
  const { text } = await generateText({ model, prompt: 'hi' });
  return { text, sent };
};

const sonnetOnBedrock: ModelInfo = {
  id: 'sonnet-aws',
  owner: 'tenant',
  deploymentOf: 'claude-sonnet-5',
  provider: 'bedrock',
  externalModelId: 'eu.anthropic.claude-sonnet-5-v1:0',
  displayName: 'Claude Sonnet 5',
  capabilities: { tools: true, images: true, reasoning: true, system: true },
  contextWindow: 200_000,
  maxOutputTokens: 64_000,
  inputCostPerMTok: 3,
  outputCostPerMTok: 15,
  credential: 'aws',
  synthetic: false,
  deprecated: false,
};

describe('the Bedrock provider', () => {
  test('a credential signs in as a role, keys, a Bedrock API key, or (the platform only) the service', () => {
    const region = 'eu-west-1';
    expect(bedrockIdentity({ provider: 'bedrock', apiKey: '', aws: { region, roleArn: 'arn:aws:iam::1:role/r', externalId: 'x' }, source: 'tenant' })).toEqual({
      kind: 'role',
      roleArn: 'arn:aws:iam::1:role/r',
      externalId: 'x',
    });
    expect(bedrockIdentity({ provider: 'bedrock', apiKey: 'secret', aws: { region, accessKeyId: 'AKIA' }, source: 'tenant' })).toEqual({
      kind: 'keys',
      accessKeyId: 'AKIA',
      secretAccessKey: 'secret',
    });
    expect(bedrockIdentity({ provider: 'bedrock', apiKey: 'bedrock-key', aws: { region }, source: 'tenant' })).toEqual({ kind: 'api_key', apiKey: 'bedrock-key' });
    expect(bedrockIdentity({ provider: 'bedrock', apiKey: '', aws: { region }, source: 'platform' })).toEqual({ kind: 'service' });
    expect(() => bedrockIdentity({ provider: 'bedrock', apiKey: '', aws: { region }, source: 'tenant' })).toThrow('never runs as the service');
  });

  test('a Bedrock API key is sent as a bearer token to the region the credential names', async () => {
    const { text, sent } = await call({ provider: 'bedrock', apiKey: 'bedrock-key', aws: { region: 'eu-west-1' }, source: 'tenant' });
    expect(text).toBe('hello from bedrock');
    const [request] = sent;
    expect(request?.url).toStartWith('https://bedrock-runtime.eu-west-1.amazonaws.com/model/');
    expect(request?.headers.get('authorization')).toBe('Bearer bedrock-key');
  });

  test("keys sign the call themselves, even when the service's own AWS credentials are in the environment", async () => {
    process.env.AWS_BEARER_TOKEN_BEDROCK = 'the-service-bearer';
    process.env.AWS_ACCESS_KEY_ID = 'AKIASERVICE';
    process.env.AWS_SECRET_ACCESS_KEY = 'service-secret';
    const { sent } = await call({ provider: 'bedrock', apiKey: 'tenant-secret', aws: { region: 'us-east-1', accessKeyId: 'AKIATENANT' }, source: 'tenant' });
    const authorization = sent[0]?.headers.get('authorization') ?? '';
    expect(authorization).toStartWith('AWS4-HMAC-SHA256 Credential=AKIATENANT/');
    expect(authorization).toContain('/us-east-1/bedrock/aws4_request');
  });

  test('settings never leave the key or the identity to the environment', () => {
    const role = bedrockSettings({ provider: 'bedrock', apiKey: '', aws: { region: 'eu-west-1', roleArn: 'arn:aws:iam::123456789012:role/r' }, source: 'tenant' });
    expect(role.apiKey).toBe('');
    expect(role.credentialProvider).toBeFunction();
    // One provider per role, so its temporary credentials are reused rather than assumed per call.
    const again = bedrockSettings({ provider: 'bedrock', apiKey: '', aws: { region: 'eu-west-1', roleArn: 'arn:aws:iam::123456789012:role/r' }, source: 'tenant' });
    expect(again.credentialProvider).toBe(role.credentialProvider as NonNullable<typeof again.credentialProvider>);
    expect(() => bedrockSettings({ provider: 'bedrock', apiKey: 'k', source: 'platform' })).toThrow('aws.region');
  });

  test("sampling rules follow the model a deployment hosts, not Bedrock's id for it", () => {
    expect(bedrockPack.callSettings({ temperature: 0.2, topP: 0.9, maxOutputTokens: 100 }, sonnetOnBedrock)).toEqual({ maxOutputTokens: 100 });
    expect(bedrockPack.callSettings({ temperature: 0.2 }, { ...sonnetOnBedrock, deploymentOf: 'claude-haiku-4-5' })).toEqual({ temperature: 0.2 });
  });
});

describe('assumed-role credentials', () => {
  /** Stands in for AssumeRole: counts calls, and hands out credentials good for an hour from `clock`. */
  function sts(clock: { now: number }) {
    let calls = 0;
    const provider = async () => {
      calls += 1;
      return { accessKeyId: `AKIA${calls}`, secretAccessKey: 's', sessionToken: 't', expiration: new Date(clock.now + 60 * 60_000) };
    };
    return { provider, calls: () => calls };
  }

  test('are reused across calls until they near expiry, then fetched once more', async () => {
    const clock = { now: Date.parse('2026-10-13T09:00:00Z') };
    const assume = sts(clock);
    const credentials = reusedUntilExpiry(assume.provider, () => clock.now);

    for (let i = 0; i < 50; i += 1) expect((await credentials()).accessKeyId).toBe('AKIA1');
    expect(assume.calls()).toBe(1);

    clock.now += 60 * 60_000 - REFRESH_BEFORE_EXPIRY_MS - 1;
    expect((await credentials()).accessKeyId).toBe('AKIA1');
    clock.now += 2;
    expect((await credentials()).accessKeyId).toBe('AKIA2');
    expect(assume.calls()).toBe(2);
  });

  test('calls landing together share one AssumeRole', async () => {
    const assume = sts({ now: Date.now() });
    const credentials = reusedUntilExpiry(assume.provider);
    await Promise.all(Array.from({ length: 20 }, () => credentials()));
    expect(assume.calls()).toBe(1);
  });

  test('credentials with no expiry are fetched once and kept', async () => {
    let calls = 0;
    const credentials = reusedUntilExpiry(async () => {
      calls += 1;
      return { accessKeyId: 'AKIA', secretAccessKey: 's' } as { accessKeyId: string; secretAccessKey: string; expiration?: Date };
    });
    await credentials();
    await credentials();
    expect(calls).toBe(1);
  });
});

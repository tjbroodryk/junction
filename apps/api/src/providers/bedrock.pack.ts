import { createAmazonBedrock, type AmazonBedrockProviderSettings } from '@ai-sdk/amazon-bedrock';
import { fromNodeProviderChain, fromTemporaryCredentials } from '@aws-sdk/credential-providers';
import { memoize } from '@smithy/core/config';
import type { BedrockAuth } from '@junction/shared/v1';
import { withoutRejectedSampling } from './anthropic.pack.js';
import type { ProviderPack, ResolvedCredential } from './provider-pack.js';

type AwsCredentials = Awaited<ReturnType<NonNullable<AmazonBedrockProviderSettings['credentialProvider']>>>;
type CredentialProvider = () => Promise<AwsCredentials>;

/** How a Bedrock credential signs in, in the order they are tried. */
export type BedrockIdentity =
  | { kind: 'role'; roleArn: string; externalId?: string }
  | { kind: 'keys'; accessKeyId: string; secretAccessKey: string }
  | { kind: 'api_key'; apiKey: string }
  | { kind: 'service' };

export function bedrockIdentity(credential: ResolvedCredential): BedrockIdentity {
  const aws = credential.aws;
  if (aws?.roleArn) return { kind: 'role', roleArn: aws.roleArn, ...(aws.externalId ? { externalId: aws.externalId } : {}) };
  if (aws?.accessKeyId) return { kind: 'keys', accessKeyId: aws.accessKeyId, secretAccessKey: credential.apiKey };
  if (credential.apiKey) return { kind: 'api_key', apiKey: credential.apiKey };
  // Validation only lets the platform's credentials get here.
  if (credential.source === 'tenant') throw new Error('A tenant Bedrock credential names a role or keys; it never runs as the service.');
  return { kind: 'service' };
}

/*
 * Credential providers are kept per identity, not per call, and each one
 * holds what it fetched until shortly before it expires. The AI SDK asks
 * for credentials on every signed request, and `fromTemporaryCredentials`
 * assumes the role every time it is asked (only an AWS SDK client memoizes
 * it, and the AI SDK signs without one), so unwrapped it is an AssumeRole
 * per model call, and STS throttles that long before Bedrock throttles
 * anything. `fromNodeProviderChain` memoizes itself.
 */
const providers = new Map<string, CredentialProvider>();

/** How long before they expire temporary credentials are fetched again: the AWS SDK's own margin. */
export const REFRESH_BEFORE_EXPIRY_MS = 5 * 60_000;

/** Reuses `provider`'s credentials until they are within REFRESH_BEFORE_EXPIRY_MS of expiring; concurrent callers share one fetch. */
export function reusedUntilExpiry<T extends { expiration?: Date }>(provider: () => Promise<T>, now: () => number = Date.now): () => Promise<T> {
  return memoize(
    provider,
    (credentials) => credentials.expiration !== undefined && credentials.expiration.getTime() - now() <= REFRESH_BEFORE_EXPIRY_MS,
    (credentials) => credentials.expiration !== undefined,
  );
}

function cached(key: string, build: () => CredentialProvider): CredentialProvider {
  let provider = providers.get(key);
  if (!provider) {
    provider = build();
    providers.set(key, provider);
  }
  return provider;
}

function credentialProvider(identity: BedrockIdentity, region: string): CredentialProvider | null {
  switch (identity.kind) {
    case 'role':
      return cached(`role:${identity.roleArn}:${identity.externalId ?? ''}:${region}`, () =>
        reusedUntilExpiry(
          fromTemporaryCredentials({
            params: {
              RoleArn: identity.roleArn,
              RoleSessionName: 'junction',
              ...(identity.externalId ? { ExternalId: identity.externalId } : {}),
            },
            clientConfig: { region },
          }),
        ),
      );
    case 'keys': {
      const { accessKeyId, secretAccessKey } = identity;
      return async () => ({ accessKeyId, secretAccessKey });
    }
    case 'service':
      return cached('service', () => fromNodeProviderChain());
    case 'api_key':
      return null;
  }
}

/**
 * The settings for `createAmazonBedrock`. `apiKey` and `credentialProvider`
 * are always set, even when empty: left out, the provider falls back to
 * `AWS_BEARER_TOKEN_BEDROCK` and `AWS_ACCESS_KEY_ID` in the environment,
 * which are the service's, and a tenant's call would quietly run on them.
 */
export function bedrockSettings(credential: ResolvedCredential, fetch?: typeof globalThis.fetch): AmazonBedrockProviderSettings {
  const aws: BedrockAuth | null | undefined = credential.aws;
  if (!aws?.region) throw new Error('A Bedrock credential needs `aws.region`.');
  const identity = bedrockIdentity(credential);
  const provider = credentialProvider(identity, aws.region);
  return {
    region: aws.region,
    apiKey: identity.kind === 'api_key' ? identity.apiKey : '',
    ...(provider ? { credentialProvider: provider } : {}),
    ...(credential.baseUrl ? { baseURL: credential.baseUrl } : {}),
    ...(credential.headers ? { headers: credential.headers } : {}),
    ...(fetch ? { fetch } : {}),
  };
}

/**
 * Supported models hosted on Amazon Bedrock. A model deployment names the Bedrock
 * model id or inference profile (`us.anthropic.claude-…`, or its ARN), which
 * is all that differs from calling the vendor directly; the model, its
 * capabilities and its prices are the supported model's.
 */
export const bedrockPack: ProviderPack = {
  kind: 'bedrock',

  create(credential, model) {
    return createAmazonBedrock(bedrockSettings(credential))(model.externalModelId);
  },

  callSettings(base, model) {
    // The model deployment's id is Bedrock's; the rule is about the model it hosts.
    return withoutRejectedSampling({ ...base }, model.deploymentOf ?? model.id);
  },

  async verify(credential) {
    // Resolving the identity proves the role can be assumed or the chain
    // finds one; a Bedrock API key has nothing to resolve.
    const provider = credentialProvider(bedrockIdentity(credential), credential.aws?.region ?? '');
    if (provider) await provider();
  },
};

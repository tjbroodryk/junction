import { PROVIDERS, type Provider, type PutCredentialBody } from '@junction/shared/v1';

const ROLE_ARN = /^arn:aws[a-z-]*:iam::\d{12}:role\/.+/;
const NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** Why `name` cannot name a credential, or null when it can. */
export function credentialNameProblem(name: string): string | null {
  return NAME.test(name) ? null : `"${name}" is not a usable credential name: lower case letters, digits, ".", "_" and "-", up to 64.`;
}

/** The body's provider, or the name when that is one. */
export function providerOf(name: string, input: PutCredentialBody): { kind: 'provider'; provider: Provider } | { kind: 'problem'; problem: string } {
  const keyed: Provider[] = PROVIDERS.filter((provider) => provider !== 'synthetic');
  const provider = input?.provider ?? ((PROVIDERS as readonly string[]).includes(name) ? (name as Provider) : undefined);
  if (!provider) return { kind: 'problem', problem: `Say which provider "${name}" is for: \`provider\` is one of ${keyed.join(', ')}.` };
  if (!keyed.includes(provider)) return { kind: 'problem', problem: `"${provider}" is not a provider a key can be registered for: ${keyed.join(', ')}.` };
  return { kind: 'provider', provider };
}

/**
 * What a credential for `provider` needs. Every provider takes a key,
 * except Bedrock, which needs a region and one of: a role to assume, an
 * access key id with its secret as `apiKey`, a Bedrock API key, or (for the
 * platform alone, `owner` null) nothing, meaning the service's own AWS
 * identity. A tenant's credential that named no identity would spend the
 * platform's.
 *
 * With `from`, the key is fetched from that credential lookup, one of
 * `lookups`, so there is none to give here; a Bedrock credential still says
 * its region, and the lookup's key is a Bedrock API key.
 */
export function credentialProblems(owner: string | null, provider: Provider, input: PutCredentialBody, lookups: ReadonlySet<string>): string[] {
  if (!input || typeof input !== 'object') return ['the body is a credential'];
  if (input.from !== undefined) return lookedUpProblems(provider, input, lookups);
  if (input.apiKey !== undefined && typeof input.apiKey !== 'string') return ['apiKey: a string'];
  const secret = typeof input.apiKey === 'string' && input.apiKey.trim().length > 0;
  if (provider !== 'bedrock') {
    const problems = secret ? [] : ['apiKey: required'];
    if (input.aws !== undefined) problems.push('aws: only a Bedrock credential takes one');
    return problems;
  }
  const aws = input.aws;
  if (!aws || typeof aws !== 'object' || typeof aws.region !== 'string' || aws.region.trim() === '') return ['aws.region: the AWS region Bedrock is called in'];
  const problems: string[] = [];
  if (aws.roleArn !== undefined && (typeof aws.roleArn !== 'string' || !ROLE_ARN.test(aws.roleArn))) problems.push('aws.roleArn: an IAM role ARN');
  if (aws.roleArn && (secret || aws.accessKeyId)) problems.push('a role to assume or keys, not both');
  if (aws.accessKeyId && !secret) problems.push('aws.accessKeyId needs its secret access key as `apiKey`');
  if (aws.externalId && !aws.roleArn) problems.push('aws.externalId goes with aws.roleArn');
  if (owner !== null && !aws.roleArn && !secret) {
    problems.push("a tenant's Bedrock credential names an identity: aws.roleArn to assume, or keys; the service's own is the platform's");
  }
  return problems;
}

function lookedUpProblems(provider: Provider, input: PutCredentialBody, lookups: ReadonlySet<string>): string[] {
  const problems: string[] = [];
  if (typeof input.from !== 'string' || !lookups.has(input.from)) {
    const known = lookups.size > 0 ? `one of ${[...lookups].join(', ')}` : 'and this install defines none (platform.credentialLookups)';
    problems.push(`from: a credential lookup the deployment config defines, ${known}`);
  }
  if (input.apiKey !== undefined) problems.push('apiKey: the key comes from the lookup; give one or the other');
  if (provider !== 'bedrock') {
    if (input.aws !== undefined) problems.push('aws: only a Bedrock credential takes one');
    return problems;
  }
  const aws = input.aws;
  if (!aws || typeof aws !== 'object' || typeof aws.region !== 'string' || aws.region.trim() === '') problems.push('aws.region: the AWS region Bedrock is called in');
  else if (aws.roleArn !== undefined || aws.accessKeyId !== undefined || aws.externalId !== undefined) {
    problems.push("aws: the region alone; the lookup's key is a Bedrock API key");
  }
  return problems;
}

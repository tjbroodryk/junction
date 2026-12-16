import { readFile } from 'node:fs/promises';
import { parse as parseYaml } from 'yaml';

/** The three AWS reads a config can come from. The SDK in production, fakes in tests. */
export interface AwsReaders {
  s3Object(bucket: string, key: string): Promise<string>;
  /** A parameter's value, decrypted when it is a SecureString. */
  ssmParameter(name: string): Promise<string>;
  secret(id: string): Promise<string>;
}

/**
 * Reads the config text from where `JUNCTION_DEPLOYMENT_CONFIG` points:
 *
 * - `s3://bucket/key`: an object in S3.
 * - `ssm:/name`: an SSM parameter (a SecureString is decrypted).
 * - `aws-sm:name-or-arn`: a Secrets Manager secret holding the whole file.
 * - `file:path`, or a path starting with `/` or `.`: a file, such as a mounted ConfigMap.
 * - anything else: the config itself, YAML or JSON.
 */
export async function loadSource(source: string, aws: () => Promise<AwsReaders>): Promise<string> {
  const value = source.trim();
  if (value.startsWith('s3://')) {
    const rest = value.slice('s3://'.length);
    const slash = rest.indexOf('/');
    if (slash <= 0) throw new Error(`"${value}" is not s3://bucket/key.`);
    return (await aws()).s3Object(rest.slice(0, slash), rest.slice(slash + 1));
  }
  if (value.startsWith('ssm:')) return (await aws()).ssmParameter(value.slice('ssm:'.length));
  if (value.startsWith('aws-sm:')) return (await aws()).secret(value.slice('aws-sm:'.length));
  if (value.startsWith('file:')) return readFile(value.slice('file:'.length).replace(/^\/\/(?=\/)/, ''), 'utf8');
  if (value.startsWith('/') || value.startsWith('.')) return readFile(value, 'utf8');
  return value;
}

/** YAML, of which JSON is a subset. */
export function parseText(text: string): unknown {
  return parseYaml(text);
}

const REFERENCE = /\$\{(env|ssm|aws-sm):([^}]+)\}/g;

/**
 * Every string in the document with its `${env:NAME}`, `${ssm:/name}` and
 * `${aws-sm:id}` (or `${aws-sm:id#field}`, for a JSON secret) references
 * replaced by what they name. So the file itself can be a ConfigMap or an
 * S3 object with nothing secret in it, and the keys stay in Secrets, the
 * environment, or AWS.
 */
export async function resolveReferences(value: unknown, env: NodeJS.ProcessEnv, aws: () => Promise<AwsReaders>, path = ''): Promise<unknown> {
  if (typeof value === 'string') {
    const found = [...value.matchAll(REFERENCE)];
    if (found.length === 0) return value;
    let out = value;
    for (const [whole, kind, name] of found) {
      const resolved = await reference(kind as 'env' | 'ssm' | 'aws-sm', (name as string).trim(), env, aws, path);
      // A function, so a `$&` in a secret is not read as a replacement pattern.
      out = out.replace(whole, () => resolved);
    }
    return out;
  }
  if (Array.isArray(value)) return Promise.all(value.map((item, index) => resolveReferences(item, env, aws, `${path}/${index}`)));
  if (value !== null && typeof value === 'object') {
    const entries = await Promise.all(Object.entries(value).map(async ([key, item]) => [key, await resolveReferences(item, env, aws, `${path}/${key}`)] as const));
    return Object.fromEntries(entries);
  }
  return value;
}

async function reference(kind: 'env' | 'ssm' | 'aws-sm', name: string, env: NodeJS.ProcessEnv, aws: () => Promise<AwsReaders>, path: string): Promise<string> {
  if (kind === 'env') {
    const found = env[name];
    if (found === undefined || found === '') throw new Error(`${path || '/'}: \${env:${name}} is not set.`);
    return found;
  }
  if (kind === 'ssm') return (await aws()).ssmParameter(name);
  const [id, field] = name.split('#') as [string, string | undefined];
  const secret = await (await aws()).secret(id);
  if (!field) return secret;
  const parsed = JSON.parse(secret) as Record<string, unknown>;
  if (typeof parsed[field] !== 'string') throw new Error(`${path || '/'}: secret ${id} has no string field "${field}".`);
  return parsed[field] as string;
}

/** The AWS SDK behind `AwsReaders`, loaded only when a config names AWS. Region and credentials come from the usual AWS environment. */
export async function awsReaders(): Promise<AwsReaders> {
  const [{ S3Client, GetObjectCommand }, { SSMClient, GetParameterCommand }, { SecretsManagerClient, GetSecretValueCommand }] = await Promise.all([
    import('@aws-sdk/client-s3'),
    import('@aws-sdk/client-ssm'),
    import('@aws-sdk/client-secrets-manager'),
  ]);
  const s3 = new S3Client({});
  const ssm = new SSMClient({});
  const secrets = new SecretsManagerClient({});
  return {
    async s3Object(bucket, key) {
      const out = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
      if (!out.Body) throw new Error(`s3://${bucket}/${key} is empty.`);
      return out.Body.transformToString();
    },
    async ssmParameter(name) {
      const out = await ssm.send(new GetParameterCommand({ Name: name, WithDecryption: true }));
      if (out.Parameter?.Value === undefined) throw new Error(`SSM parameter ${name} has no value.`);
      return out.Parameter.Value;
    },
    async secret(id) {
      const out = await secrets.send(new GetSecretValueCommand({ SecretId: id }));
      if (out.SecretString === undefined) throw new Error(`Secret ${id} has no string value.`);
      return out.SecretString;
    },
  };
}

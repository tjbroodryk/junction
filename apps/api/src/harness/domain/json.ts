/**
 * JSON helpers the workflow nodes and the tool gate share: pointers,
 * templates, and a validator for the subset of JSON Schema a tool input or a
 * node edge actually uses.
 *
 * Hand-written rather than a dependency on a full validator, and that is a
 * trade worth stating: `ajv` would cover every keyword, and most of them are
 * never used on a tool schema. What is here — types, required, enum,
 * properties, items, nullable unions, additionalProperties — is what the
 * model actually gets wrong, and a smaller validator is one whose error
 * messages can be shaped for a model to read.
 */

export type JsonSchema = Record<string, unknown>;

/** `/a/b/0` into a value. An empty pointer is the value itself. */
export function pointer(value: unknown, path: string): unknown {
  if (path === '' || path === '/') return value;
  const segments = path.startsWith('/') ? path.slice(1).split('/') : path.split('.');
  let current: unknown = value;
  for (const raw of segments) {
    const segment = raw.replace(/~1/g, '/').replace(/~0/g, '~');
    if (current === null || current === undefined) return undefined;
    if (Array.isArray(current)) {
      const index = Number(segment);
      current = Number.isInteger(index) ? current[index] : undefined;
      continue;
    }
    if (typeof current !== 'object') return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

/**
 * `{{/path}}` and `{{path.to.field}}` substituted from `scope`.
 *
 * A string that is exactly one template keeps the value's type, so a mapping
 * can hand an object or a number on rather than its JSON text. Anything else
 * interpolates as text, objects as JSON.
 */
export function template(input: unknown, scope: unknown): unknown {
  if (typeof input === 'string') return templateString(input, scope);
  if (Array.isArray(input)) return input.map((item) => template(item, scope));
  if (input !== null && typeof input === 'object') {
    return Object.fromEntries(
      Object.entries(input as Record<string, unknown>).map(([key, value]) => [
        key,
        template(value, scope),
      ]),
    );
  }
  return input;
}

const WHOLE = /^\{\{\s*([^}]+?)\s*\}\}$/;
const PART = /\{\{\s*([^}]+?)\s*\}\}/g;

function templateString(text: string, scope: unknown): unknown {
  const whole = WHOLE.exec(text);
  if (whole) return pointer(scope, whole[1] as string);
  return text.replace(PART, (_, path: string) => {
    const value = pointer(scope, path);
    if (value === undefined || value === null) return '';
    return typeof value === 'string' ? value : JSON.stringify(value);
  });
}

export interface SchemaProblem {
  path: string;
  message: string;
}

/** Validates `value` against the supported subset. Empty means valid. */
export function validate(schema: JsonSchema | undefined, value: unknown, path = ''): SchemaProblem[] {
  if (!schema) return [];
  const problems: SchemaProblem[] = [];
  const at = path === '' ? '/' : path;

  const types = typesOf(schema);
  if (types.length > 0 && !types.some((type) => matchesType(type, value))) {
    problems.push({ path: at, message: `expected ${types.join(' or ')}, got ${describe(value)}` });
    return problems;
  }

  if (Array.isArray(schema.enum) && !schema.enum.some((option) => deepEqual(option, value))) {
    problems.push({ path: at, message: `must be one of ${JSON.stringify(schema.enum)}` });
  }

  if ('const' in schema && !deepEqual(schema.const, value)) {
    problems.push({ path: at, message: `must be ${JSON.stringify(schema.const)}` });
  }

  for (const branchKey of ['anyOf', 'oneOf'] as const) {
    const branches = schema[branchKey];
    if (Array.isArray(branches)) {
      const ok = branches.some((branch) => validate(branch as JsonSchema, value, path).length === 0);
      if (!ok) problems.push({ path: at, message: `matches none of ${branchKey}` });
    }
  }

  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    const properties = (schema.properties ?? {}) as Record<string, JsonSchema>;
    for (const name of (schema.required as string[] | undefined) ?? []) {
      if (!(name in record)) problems.push({ path: `${path}/${name}`, message: 'is required' });
    }
    for (const [name, child] of Object.entries(properties)) {
      if (name in record) problems.push(...validate(child, record[name], `${path}/${name}`));
    }
    if (schema.additionalProperties === false) {
      for (const name of Object.keys(record)) {
        if (!(name in properties)) {
          problems.push({ path: `${path}/${name}`, message: 'is not an allowed property' });
        }
      }
    } else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
      for (const [name, child] of Object.entries(record)) {
        if (!(name in properties)) {
          problems.push(
            ...validate(schema.additionalProperties as JsonSchema, child, `${path}/${name}`),
          );
        }
      }
    }
  }

  if (Array.isArray(value)) {
    const items = schema.items;
    if (items && typeof items === 'object' && !Array.isArray(items)) {
      value.forEach((item, index) =>
        problems.push(...validate(items as JsonSchema, item, `${path}/${index}`)),
      );
    }
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      problems.push({ path: at, message: `needs at least ${schema.minItems} items` });
    }
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      problems.push({ path: at, message: `allows at most ${schema.maxItems} items` });
    }
  }

  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
      problems.push({ path: at, message: `must be at least ${schema.minLength} characters` });
    }
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
      problems.push({ path: at, message: `must be at most ${schema.maxLength} characters` });
    }
    if (typeof schema.pattern === 'string' && !new RegExp(schema.pattern).test(value)) {
      problems.push({ path: at, message: `must match ${schema.pattern}` });
    }
  }

  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      problems.push({ path: at, message: `must be >= ${schema.minimum}` });
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      problems.push({ path: at, message: `must be <= ${schema.maximum}` });
    }
  }

  return problems;
}

/**
 * Whether every value `producer` can emit is one `consumer` accepts.
 *
 * Structural and deliberately conservative in one direction: it refuses when
 * it can prove a mismatch and allows when either side says nothing. A
 * consumer that requires a property the producer does not promise is a
 * mismatch; a producer with extra properties is fine. Types must overlap;
 * nested objects recurse. That catches the edge that actually goes wrong in
 * practice — a scorer emitting `{ score }` wired into a node wanting
 * `{ rating }` — without pretending to be a subtyping engine.
 */
export function compatible(producer: JsonSchema | undefined, consumer: JsonSchema | undefined): SchemaProblem[] {
  if (!producer || !consumer) return [];
  return compatibleAt(producer, consumer, '');
}

function compatibleAt(producer: JsonSchema, consumer: JsonSchema, path: string): SchemaProblem[] {
  const problems: SchemaProblem[] = [];
  const at = path === '' ? '/' : path;
  const produced = typesOf(producer);
  const consumed = typesOf(consumer);

  if (produced.length > 0 && consumed.length > 0) {
    const impossible = produced.filter((type) => !consumed.includes(type) && !(type === 'integer' && consumed.includes('number')));
    if (impossible.length > 0) {
      problems.push({
        path: at,
        message: `producer emits ${impossible.join(', ')} which the consumer does not accept (${consumed.join(', ')})`,
      });
      return problems;
    }
  }

  const consumerProps = consumer.properties as Record<string, JsonSchema> | undefined;
  if (consumerProps) {
    const producerProps = (producer.properties ?? {}) as Record<string, JsonSchema>;
    const promised = new Set((producer.required as string[] | undefined) ?? []);
    for (const name of (consumer.required as string[] | undefined) ?? []) {
      if (!(name in producerProps) || !promised.has(name)) {
        if (producer.properties !== undefined) {
          problems.push({ path: `${path}/${name}`, message: 'required by the consumer but not promised by the producer' });
        }
      }
    }
    for (const [name, child] of Object.entries(consumerProps)) {
      const producedChild = producerProps[name];
      if (producedChild) problems.push(...compatibleAt(producedChild, child, `${path}/${name}`));
    }
  }

  const consumerItems = consumer.items;
  const producerItems = producer.items;
  if (
    consumerItems && producerItems &&
    typeof consumerItems === 'object' && typeof producerItems === 'object' &&
    !Array.isArray(consumerItems) && !Array.isArray(producerItems)
  ) {
    problems.push(...compatibleAt(producerItems as JsonSchema, consumerItems as JsonSchema, `${path}/[]`));
  }

  return problems;
}

function typesOf(schema: JsonSchema): string[] {
  const declared = schema.type;
  const types = Array.isArray(declared) ? (declared as string[]) : typeof declared === 'string' ? [declared] : [];
  if (schema.nullable === true && !types.includes('null')) types.push('null');
  return types;
}

function matchesType(type: string, value: unknown): boolean {
  switch (type) {
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'null':
      return value === null;
    case 'array':
      return Array.isArray(value);
    case 'object':
      return value !== null && typeof value === 'object' && !Array.isArray(value);
    default:
      return true;
  }
}

function describe(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (typeof a !== 'object') return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) return false;
  return keys.every((key) => deepEqual(left[key], right[key]));
}

/** Deterministic JSON, for cache keys and frame inputs. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`);
  return `{${entries.join(',')}}`;
}

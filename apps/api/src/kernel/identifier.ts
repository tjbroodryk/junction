import { InvariantViolation } from './domain-error.js';
import { ValueObject } from './value-object.js';

/**
 * Prefixed identity value object — `conv_9f2c…`. The prefix makes an id
 * self-describing in logs and makes passing an `AttemptId` where a
 * `ConversationId` is expected a compile-time error rather than a mystery 404.
 */
export abstract class Identifier extends ValueObject {
  abstract readonly prefix: string;

  readonly value: string;

  protected constructor(value: string) {
    super();
    this.value = value;
  }

  /** Called by subclasses after `super(value)` so `prefix` is initialised. */
  protected validate(): void {
    const { prefix, value } = this;
    if (!value.startsWith(`${prefix}_`) || value.length <= prefix.length + 1) {
      throw new InvariantViolation(`Identifier "${value}" is not a valid ${prefix} id`);
    }
    this.seal();
  }

  toString(): string {
    return this.value;
  }

  toJSON(): string {
    return this.value;
  }
}

/**
 * A new prefixed identifier: 12 hex of the milliseconds since the epoch,
 * then 12 random. Time first, as UUIDv7 puts it, so ids made now sort after
 * those made before, and a table's key index takes new rows at its right
 * edge: the pages a year of history pushes out of memory are old ones, not
 * the ones every insert lands on. 48 random bits a millisecond leave a clash
 * a few in a billion even at a thousand ids a millisecond.
 */
export function newIdValue(prefix: string, now = Date.now()): string {
  return `${prefix}_${now.toString(16).padStart(12, '0')}${randomHex(6)}`;
}

function randomHex(bytes: number): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * An identifier's whole public surface, parameterised by its prefix.
 *
 * Spelled out rather than inferred from the class below for two reasons. The
 * emit needs it — an anonymous class with protected members has no name to put
 * in a `.d.ts` — and the literal `P` is what makes these types *nominal*:
 * `PrefixedId<'conv'>` and `PrefixedId<'step'>` are structurally different, so
 * passing a step id where a conversation id belongs is a compile error rather
 * than a mystery 404.
 */
export interface PrefixedId<P extends string> {
  readonly prefix: P;
  readonly value: string;
  equals(other: PrefixedId<P> | null | undefined): boolean;
  toString(): string;
  toJSON(): string;
}

export interface IdentifierFactory<P extends string> {
  /** Parses an id a caller sent. Throws `InvariantViolation` on a bad shape. */
  from(value: string): PrefixedId<P>;
  /** Mints a new one. */
  create(): PrefixedId<P>;
  /** The prefix, for building a `LIKE` or an error message. */
  readonly prefix: P;
}

/**
 * The identifier classes this service uses, declared in one place.
 *
 * A factory rather than a hand-written class per id, because the only thing
 * that differs between them is a four-character string, and writing thirty
 * lines of boilerplate to say so is how one of them ends up validating nothing.
 */
export function identifierClass<P extends string>(prefix: P): IdentifierFactory<P> {
  class Id extends Identifier {
    readonly prefix = prefix;

    constructor(value: string) {
      super(value);
      this.validate();
    }
  }

  return {
    prefix,
    from: (value: string) => new Id(value),
    create: () => new Id(newIdValue(prefix)),
  };
}

/*
 * Each id is a value *and* a type under one name, which is what lets a call
 * site read `AttemptId.from(raw)` and a signature read `(id: AttemptId)`.
 *
 * The type comes off `create` rather than `InstanceType<typeof …>` because the
 * constructor is deliberately private: `InstanceType` requires a public one,
 * and widening the constructor to satisfy a type alias would put back exactly
 * the unvalidated `new AttemptId('nonsense')` the private constructor exists to
 * prevent.
 */
/**
 * A tenant is the deployer's own label, sent with each request
 * (`Junction-Tenant: user-123`), not an id junction mints: the first request
 * naming one creates it. Letters, digits, `.`, `_` and `-`, so it can lead a
 * resource key (`user-123::llm::…`) without a `:` of its own. The words that
 * already lead keys or policies are not tenants.
 */
const TENANT_LABEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const RESERVED_TENANT_IDS: ReadonlySet<string> = new Set(['platform', 'defaults', 'llm', 'tool', 'tool-queue']);

export function tenantIdProblem(value: string): string | null {
  if (!TENANT_LABEL.test(value)) return `"${value}" is not a tenant: letters, digits, ".", "_" or "-", starting with a letter or digit, up to 128.`;
  if (RESERVED_TENANT_IDS.has(value)) return `"${value}" is reserved and cannot be a tenant.`;
  return null;
}

class TenantLabel extends ValueObject {
  readonly kind = 'tenant' as const;

  constructor(readonly value: string) {
    super();
    const problem = tenantIdProblem(value);
    if (problem) throw new InvariantViolation(problem);
    this.seal();
  }

  toString(): string {
    return this.value;
  }

  toJSON(): string {
    return this.value;
  }
}

export const TenantId = { from: (value: string) => new TenantLabel(value) };
export type TenantId = TenantLabel;

export const ConversationId = identifierClass('conv');
export type ConversationId = ReturnType<typeof ConversationId.create>;

export const AttemptId = identifierClass('att');
export type AttemptId = ReturnType<typeof AttemptId.create>;

export const ToolCallId = identifierClass('tc');
export type ToolCallId = ReturnType<typeof ToolCallId.create>;

export const ReservationId = identifierClass('rsv');
export type ReservationId = ReturnType<typeof ReservationId.create>;

export const PolicyId = identifierClass('pol');
export type PolicyId = ReturnType<typeof PolicyId.create>;

export const RunId = identifierClass('run');
export type RunId = ReturnType<typeof RunId.create>;

/**
 * `{prefix}_{runId}.{12 hex}`: an id that is always some run's. The run can
 * be read back off the id without a table mapping one to the other, so a
 * lookup by id can name the run too, which is what lets a table keyed and
 * partitioned by run go straight to the right partition. And a run's rows
 * sit together in the key index, in the order their runs were made. No
 * `create`.
 */
function runScopedIdentifier<P extends string>(prefix: P) {
  const ids = identifierClass(prefix);
  return {
    prefix: ids.prefix,
    from: ids.from,
    forRun: (runId: string) => ids.from(`${prefix}_${runId}.${randomHex(6)}`),
    /** Null for an id not minted by `forRun`, such as one a caller made up. */
    runOf(id: string): string | null {
      const dot = id.lastIndexOf('.');
      return id.startsWith(`${prefix}_`) && dot > prefix.length + 1 ? id.slice(prefix.length + 1, dot) : null;
    },
  };
}

export const FrameId = runScopedIdentifier('frm');
export type FrameId = ReturnType<typeof FrameId.forRun>;

export const InterruptId = runScopedIdentifier('int');
export type InterruptId = ReturnType<typeof InterruptId.forRun>;

export const EventId = identifierClass('evt');
export type EventId = ReturnType<typeof EventId.create>;

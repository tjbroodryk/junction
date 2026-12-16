/**
 * `--name value`, `--flag`, `--name=value`, and positionals. Forty lines
 * instead of a dependency, because a CLI that exists to test a service should
 * not add a package the service does not need.
 */
export interface Parsed {
  positionals: string[];
  flags: Record<string, string | boolean>;
}

export function parseArgs(argv: string[]): Parsed {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    if (!arg.startsWith('--')) {
      positionals.push(arg);
      continue;
    }
    const body = arg.slice(2);
    const eq = body.indexOf('=');
    if (eq !== -1) {
      flags[body.slice(0, eq)] = body.slice(eq + 1);
      continue;
    }
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      flags[body] = next;
      i += 1;
    } else {
      flags[body] = true;
    }
  }
  return { positionals, flags };
}

export function str(flags: Parsed['flags'], name: string, fallback?: string): string | undefined {
  const value = flags[name];
  if (typeof value === 'string') return value;
  return fallback;
}

export function num(flags: Parsed['flags'], name: string, fallback: number): number {
  const value = Number(flags[name]);
  return Number.isFinite(value) ? value : fallback;
}

export function bool(flags: Parsed['flags'], name: string): boolean {
  return flags[name] === true || flags[name] === 'true';
}

/** A flag that is JSON, or a path to a file that is. */
export async function json<T = unknown>(flags: Parsed['flags'], name: string, fallback: T): Promise<T> {
  const value = flags[name];
  if (typeof value !== 'string') return fallback;
  const text = value.trim().startsWith('{') || value.trim().startsWith('[') || value.trim().startsWith('"')
    ? value
    : await Bun.file(value).text();
  return JSON.parse(text) as T;
}

export function fail(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

/**
 * Where this package's own diagnostics go.
 *
 * A seam rather than a direct `@nestjs/common` import, because the core of
 * this package deliberately does not depend on Nest: `observe()` is called
 * from plain functions, from the load generator, and from tests that never
 * build a container, and a transitive Nest import would make all of those
 * carry a framework to record a duration. The one process that does have Nest
 * installs its logger at bootstrap and the output is indistinguishable.
 *
 * The messages that come through here are all of one kind — telemetry failing
 * to leave the process. None of them is a reason to stop serving traffic, and
 * every one of them is a reason somebody should know.
 */
export interface TelemetryLogger {
  log(message: string, context?: string): void;
  warn(message: string, context?: string): void;
  error(message: string, context?: string): void;
  debug(message: string, context?: string): void;
}

const CONSOLE: TelemetryLogger = {
  log: (message, context) => console.log(prefix(message, context)),
  warn: (message, context) => console.warn(prefix(message, context)),
  error: (message, context) => console.error(prefix(message, context)),
  debug: () => {},
};

function prefix(message: string, context?: string): string {
  return context ? `[${context}] ${message}` : message;
}

let current: TelemetryLogger = CONSOLE;

/** Hands this package a logger. Called once, from the composition root. */
export function setTelemetryLogger(logger: TelemetryLogger): void {
  current = logger;
}

export function telemetryLogger(): TelemetryLogger {
  return current;
}

/**
 * The one piece of this package that needs Nest.
 *
 * Split out so the core stays importable from a plain function, a script or a
 * test that never builds a container — see `../index.ts`. There is
 * deliberately no `ObservabilityModule` here: what a module would provide is
 * this middleware plus the collectors that read *an application's own*
 * infrastructure, and those cannot live in a package that knows nothing about
 * a connection pool. The app owns the module; this owns the middleware.
 */
export { TelemetryMiddleware } from '../http/telemetry.middleware.js';
export { FlushTelemetryMiddleware, beforeResponseEnd } from '../http/before-response-end.js';

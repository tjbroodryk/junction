import { Entrypoint, type EntrypointHandler } from '../entrypoint.js';

/**
 * Takes pushed work at `/v1/internal/*` and answers health checks, nothing
 * else unless `http` is asked for too: a Lambda function, a Knative service
 * behind a Trigger, a Cloud Run service Cloud Tasks calls. Every pod
 * advances runs whatever its entrypoints; this one is for a pod that
 * does only that.
 */
@Entrypoint({ name: 'internal' })
export class InternalEntrypoint implements EntrypointHandler {}

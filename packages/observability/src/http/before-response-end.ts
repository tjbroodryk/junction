import { Injectable, type NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { flushTelemetry, flushesPerRequest } from '../telemetry.js';

/**
 * Runs `work` after a response has been written but before it is ended, and
 * for no longer than `capMs`.
 *
 * On a runtime that freezes or throttles a process the moment it has
 * answered (Lambda, Knative and Cloud Run without always-on CPU), work left
 * for after the response may never run. This is the last moment that is
 * still inside the request. A stream ends here too, so it covers server-sent
 * events as well as plain responses.
 */
export function beforeResponseEnd(response: Response, work: () => Promise<unknown>, capMs: number): void {
  const end = response.end.bind(response) as (...args: unknown[]) => Response;
  let ending = false;
  response.end = ((...args: unknown[]) => {
    if (ending) return response;
    ending = true;
    const cap = new Promise((resolve) => setTimeout(resolve, capMs).unref?.());
    void Promise.race([work().catch(() => undefined), cap]).then(() => end(...args));
    return response;
  }) as Response['end'];
}

/** With `OTEL_FLUSH_ON_RESPONSE=on`, every response waits for buffered spans and metrics to be sent. */
@Injectable()
export class FlushTelemetryMiddleware implements NestMiddleware {
  use(_request: Request, response: Response, next: NextFunction): void {
    if (flushesPerRequest()) beforeResponseEnd(response, flushTelemetry, 2_000);
    next();
  }
}

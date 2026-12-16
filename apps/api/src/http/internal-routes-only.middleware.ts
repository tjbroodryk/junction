import { Injectable, type NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';

const INTERNAL_ROUTES = /^\/v1\/(health|internal)(\/|$|\?)/;

/**
 * On a pod without the `http` entrypoint: health checks and pushed work
 * and nothing else, so a function or service that only the platform should
 * call cannot be used as a second front door to the API.
 */
@Injectable()
export class InternalRoutesOnlyMiddleware implements NestMiddleware {
  use(request: Request, response: Response, next: NextFunction): void {
    if (INTERNAL_ROUTES.test(request.originalUrl)) {
      next();
      return;
    }
    response.status(404).json({ error: 'this pod serves only /v1/health and /v1/internal; the API is the http entrypoint' });
  }
}

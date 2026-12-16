import type { INestApplication } from '@nestjs/common';
import { JUNCTION_CONFIG, type JunctionConfig } from '../../config.js';
import { Entrypoint, type EntrypointHandler } from '../entrypoint.js';

/** The whole API, for clients. Owns CORS, which only the API needs. */
@Entrypoint({ name: 'http', roles: { http: true } })
export class HttpEntrypoint implements EntrypointHandler {
  configure(app: INestApplication): void {
    const config = app.get<JunctionConfig>(JUNCTION_CONFIG);
    app.enableCors({ origin: config.corsOrigin, exposedHeaders: ['x-vercel-ai-ui-message-stream'] });
  }
}

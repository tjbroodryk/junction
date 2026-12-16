import { Injectable, type OnApplicationShutdown } from '@nestjs/common';
import { stopTelemetry } from '@junction/observability';

/** Stops the scrape endpoint and flushes spans when Nest shuts down; `main.ts` started them. */
@Injectable()
export class TelemetryShutdown implements OnApplicationShutdown {
  async onApplicationShutdown(): Promise<void> {
    await stopTelemetry();
  }
}

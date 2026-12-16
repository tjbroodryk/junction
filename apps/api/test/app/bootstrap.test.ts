import { describe, expect, test } from 'bun:test';
import 'reflect-metadata';
import { SERVICE_KEY } from '../support/service.js';

/**
 * The dependency graph, built.
 *
 * No database: the pool connects lazily, so every provider resolves, writing
 * the built-in tenant policies fails and is logged, and what this proves is that every
 * `@Inject` token in the service has exactly one binding. The failure mode it
 * catches — a provider nobody registered — is otherwise found by the first
 * request after a deploy.
 */
describe('the application graph', () => {
  test('every provider resolves without a database', async () => {
    process.env.DATABASE_URL = 'postgres://nobody:nothing@127.0.0.1:1/none';
    process.env.JUNCTION_SCHEDULER = 'local';
    process.env.JUNCTION_API_KEY = SERVICE_KEY;

    const { NestFactory } = await import('@nestjs/core');
    const { AppModule } = await import('../../src/app.module.js');
    const { Harness } = await import('../../src/harness/application/harness.js');
    const { RunService } = await import('../../src/harness/application/run.service.js');
    const { InterruptService } = await import('../../src/harness/application/interrupt.service.js');

    const app = await NestFactory.createApplicationContext(AppModule.forRoot(),{ logger: false });
    try {
      await app.init();
      expect(app.get(Harness)).toBeInstanceOf(Harness);
      expect(app.get(RunService)).toBeInstanceOf(RunService);
      expect(app.get(InterruptService)).toBeInstanceOf(InterruptService);
    } finally {
      await app.close();
    }
  });
});

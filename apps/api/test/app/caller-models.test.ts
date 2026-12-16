import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { Junction, agent, type Interrupt } from '@junction/sdk';
import { supportedInfo } from '../../src/models/domain/deployments.js';
import { supportedModel } from '../../src/models/domain/supported-models.js';
import { syntheticPack } from '../../src/providers/synthetic.pack.js';
import { TEST_URL, closeTestPool, truncateAll } from '../support/database.js';
import { SERVICE_KEY, serviceHeaders } from '../support/service.js';

/** A model on the `caller` provider, end to end: registered over HTTP, run with the SDK, on Postgres. */
describe('a model the caller calls, over HTTP', () => {
  let app: INestApplication;
  let base = '';
  const TENANT = 'callers';

  beforeAll(async () => {
    await truncateAll();
    Object.assign(process.env, {
      DATABASE_URL: TEST_URL,
      JUNCTION_SCHEDULER: 'local',
      JUNCTION_EVENT_BUS: 'memory',
      JUNCTION_API_KEY: SERVICE_KEY,
    });
    const { NestFactory } = await import('@nestjs/core');
    const { AppModule } = await import('../../src/app.module.js');
    app = await NestFactory.create(AppModule.forRoot(), { logger: false });
    app.setGlobalPrefix('v1');
    await app.listen(0);
    base = (await app.getUrl()).replace('[::1]', 'localhost');
  });

  afterAll(async () => {
    await app?.close();
    await closeTestPool();
  });

  test('a deployment on `caller` needs no credential, and the SDK answers its turns with its own model', async () => {
    const put = await fetch(`${base}/v1/models/mine`, {
      method: 'PUT',
      headers: { ...serviceHeaders(TENANT), 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'synthetic-fast', provider: 'caller' }),
    });
    expect(put.status).toBe(200);
    expect(((await put.json()) as { provider: string }).provider).toBe('caller');

    const fast = supportedModel('synthetic-fast');
    if (!fast) {
      throw new Error('synthetic-fast is not a supported model');
    }
    // Stands in for the caller's provider model: an AI SDK model like any other.
    const mine = syntheticPack.create({ provider: 'synthetic', apiKey: '', source: 'tenant' }, supportedInfo(fast));

    const client = new Junction({ apiKey: SERVICE_KEY, baseUrl: base }).tenant(TENANT);
    const opened: string[] = [];
    const { run, output } = await client.agents.run(agent({ name: 'greeter', model: 'mine' }), {
      prompt: 'hi',
      models: { mine },
      onEvent: (event) => {
        if (event.type === 'interrupt' && event.interrupt.kind === 'model_call' && event.interrupt.status === 'open') {
          opened.push(event.interrupt.id);
        }
      },
    });

    expect(run.status).toBe('completed');
    expect(String(output).length).toBeGreaterThan(0);
    expect(opened).toHaveLength(1);

    const got = await fetch(`${base}/v1/interrupts/${opened[0]}`, { headers: serviceHeaders(TENANT) });
    const call = (await got.json()) as Interrupt;
    expect(call.status).toBe('resolved');
    expect(call.payload.request).toBeNull();
    expect(call.resolution?.outcome).toBe('success');
  });
});

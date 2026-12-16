import { describe, test } from 'bun:test';
import { RabbitMqEventBus } from '../../src/event-bus/infrastructure/rabbitmq/rabbitmq-event-bus.js';
import { eventBusContract } from '../event-bus/event-bus-contract.js';
import { deleteEverythingUnder } from '../support/rabbitmq.js';

/**
 * Against a real broker, opt-in so the default suite needs only Postgres:
 *
 *   docker compose --profile rabbitmq up -d --wait
 *   TEST_RABBITMQ_URL=amqp://guest:guest@localhost:5673 bun test test/integration/rabbitmq
 */
const URL = process.env.TEST_RABBITMQ_URL;

if (URL) {
  eventBusContract('rabbitmq', async () => {
    // A prefix per test, so durable queues from one cannot feed another.
    const prefix = `test_${crypto.randomUUID().slice(0, 8)}`;
    const a = new RabbitMqEventBus({ url: URL, prefix });
    const b = new RabbitMqEventBus({ url: URL, prefix });
    return {
      a,
      b,
      close: async () => {
        await Promise.all([a.stop(), b.stop()]);
        await deleteEverythingUnder(prefix);
      },
    };
  });
} else {
  describe('event bus contract: rabbitmq', () => {
    test.skip('TEST_RABBITMQ_URL is not set', () => {});
  });
}

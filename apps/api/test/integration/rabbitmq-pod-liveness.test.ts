import { describe, test } from 'bun:test';
import { RabbitMqPodLiveness } from '../../src/harness/infrastructure/rabbitmq/rabbitmq-pod-liveness.js';
import { podLivenessContract } from '../harness/pod-liveness-contract.js';
import { closeConnection } from '../support/rabbitmq.js';

/**
 * Against a real broker, opt-in like the event bus's, with the event exchange plugin on:
 *
 *   docker compose --profile rabbitmq up -d --wait
 *   TEST_RABBITMQ_URL=amqp://guest:guest@localhost:5673 bun test test/integration/rabbitmq
 */
const URL = process.env.TEST_RABBITMQ_URL;

if (URL) {
  podLivenessContract('rabbitmq', async () => {
    const prefix = `test_${crypto.randomUUID().slice(0, 8)}`;
    return {
      make: () => new RabbitMqPodLiveness({ url: URL, prefix }),
      kill: (podId) => closeConnection(`junction liveness ${podId}`),
      pushes: true,
      close: async () => {},
    };
  });
} else {
  describe('pod liveness contract: rabbitmq', () => {
    test.skip('TEST_RABBITMQ_URL is not set', () => {});
  });
}

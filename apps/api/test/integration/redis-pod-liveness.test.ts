import { RedisPodLiveness } from '../../src/harness/infrastructure/redis/redis-pod-liveness.js';
import { podLivenessContract } from '../harness/pod-liveness-contract.js';
import { closeTestRedis, testRedis } from '../support/redis.js';

podLivenessContract('redis', async () => {
  const prefix = `test_${crypto.randomUUID().slice(0, 8)}`;
  const liveness = new RedisPodLiveness(testRedis(), { prefix });
  return {
    make: () => new RedisPodLiveness(testRedis(), { prefix }),
    // A dead pod is one whose key has expired; deleting it is the same without waiting out the TTL.
    kill: async (podId) => {
      await testRedis().del(liveness.keyOf(podId));
    },
    pushes: false,
    close: closeTestRedis,
  };
});

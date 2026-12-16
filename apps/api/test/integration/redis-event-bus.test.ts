import { afterEach, describe, expect, test } from 'bun:test';
import { RedisEventBus } from '../../src/event-bus/infrastructure/redis/redis-event-bus.js';
import { eventBusContract, eventually } from '../event-bus/event-bus-contract.js';
import { deleteTestKeys, testKeys, testRedis } from '../support/redis.js';

const TENANT = 'ten_test0000000000000000';

eventBusContract('redis', async () => {
  // A prefix per test, so one test's streams cannot feed another.
  const prefix = `test_${crypto.randomUUID().slice(0, 8)}`;
  const a = new RedisEventBus(testRedis(), { prefix });
  const b = new RedisEventBus(testRedis(), { prefix });
  return {
    a,
    b,
    close: async () => {
      await Promise.all([a.stop(), b.stop()]);
      await deleteTestKeys(`${prefix}:*`);
    },
  };
});

/** What only the Redis bus has to get right: not sending pods what they do not listen for, and not storing what nobody will read. */
describe('redis event bus', () => {
  let prefix = '';
  const buses: RedisEventBus[] = [];
  const bus = () => {
    const made = new RedisEventBus(testRedis(), { prefix });
    buses.push(made);
    return made;
  };

  afterEach(async () => {
    await Promise.all(buses.splice(0).map((made) => made.stop()));
    await deleteTestKeys(`${prefix}:*`);
  });

  test('a pod is sent the publishes its listeners want, and no others', async () => {
    prefix = `test_${crypto.randomUUID().slice(0, 8)}`;
    const b = bus();
    b.subscribe({ name: 'cancels', topics: ['run.cancel_requested'], delivery: 'broadcast', handle: () => {} });
    b.subscribe({ name: 'watchers', topics: ['run.*'], delivery: 'broadcast', signalsOnly: true, handle: () => {} });
    await b.start();
    // PUBLISH answers with how many subscribers it reached.
    expect(await testRedis().publish(`${prefix}:bus:event:run.cancel_requested`, '{}')).toBe(1);
    expect(await testRedis().publish(`${prefix}:bus:event:run.completed`, '{}')).toBe(0);
    expect(await testRedis().publish(`${prefix}:bus:signal:run.waiting`, '{}')).toBe(1);
  });

  test('an event two of a pod\'s patterns match is handled once by each listener', async () => {
    prefix = `test_${crypto.randomUUID().slice(0, 8)}`;
    const a = bus();
    const b = bus();
    const heard: string[] = [];
    b.subscribe({ name: 'one', topics: ['run.*'], delivery: 'broadcast', handle: (event) => void heard.push(`one:${event.type}`) });
    b.subscribe({ name: 'two', topics: ['run.#'], delivery: 'broadcast', handle: (event) => void heard.push(`two:${event.type}`) });
    await a.start();
    await b.start();
    await a.publish([{ type: 'run.completed', tenantId: TENANT, key: 'r', payload: {} }]);
    await eventually(() => expect(heard.sort()).toEqual(['one:run.completed', 'two:run.completed']), 3_000);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(heard).toHaveLength(2);
  });

  test('a publish no group wants is not stored', async () => {
    prefix = `test_${crypto.randomUUID().slice(0, 8)}`;
    const a = bus();
    a.subscribe({ name: 'failures', topics: ['#.failed'], delivery: 'group', handle: () => {} });
    await a.start();
    await a.publish([{ type: 'run.completed', tenantId: TENANT, key: 'r', payload: {} }]);
    await a.publish([{ type: 'run.failed', tenantId: TENANT, key: 'r', payload: {} }]);
    const streams = (await testKeys(`${prefix}:*`)).filter((key) => key.includes(':group:'));
    expect(streams).toEqual([`${prefix}:{bus}:group:failures`]);
  });
});

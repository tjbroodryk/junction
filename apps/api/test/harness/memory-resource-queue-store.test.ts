import { MemoryHarnessStore } from '../../src/harness/infrastructure/memory/memory-harness-store.js';
import { MemoryResourceQueueStore } from '../../src/harness/infrastructure/memory/memory-resource-queue-store.js';
import { SystemClock } from '../../src/kernel/index.js';
import { resourceQueueStoreContract } from './resource-queue-store-contract.js';

resourceQueueStoreContract('memory', async () => {
  let store = new MemoryHarnessStore(new SystemClock());
  let queue = new MemoryResourceQueueStore(store);
  return {
    get queue() {
      return queue;
    },
    get store() {
      return store;
    },
    pauses: null,
    tenant: async (id = 'ten_test0000000000000000') => id,
    reset: async () => {
      store = new MemoryHarnessStore(new SystemClock());
      queue = new MemoryResourceQueueStore(store);
    },
    close: async () => {},
  };
}, { pauses: false });

import { MemoryEventBus } from '../../src/event-bus/infrastructure/memory/memory-event-bus.js';
import { eventBusContract } from './event-bus-contract.js';

eventBusContract('memory', async () => {
  // One pod: both "pods" are the same bus.
  const bus = new MemoryEventBus();
  return { a: bus, b: bus, close: () => bus.stop() };
});

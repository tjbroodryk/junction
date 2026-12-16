import { type DynamicModule, Global, Inject, Logger, Module, type OnApplicationBootstrap, type OnApplicationShutdown, type Provider } from '@nestjs/common';
import { type Connection, type RedisSettings, chosen, rabbitFromEnv, redisFromEnv } from '../backend.js';
import { REDIS, type RedisClient } from '../redis.module.js';
import type { Env } from '../env.js';
import { DATABASE, DATABASE_URL, type Database } from '../database/database.module.js';
import { UNIT_OF_WORK, type UnitOfWork } from '../database/unit-of-work.js';
import { POD_ID } from '../kernel/index.js';
import { AfterCommitPublisher, EVENT_BUS, EVENT_PUBLISHER, PUBLISHED_EVENTS, PublishedEvents, type EventBus } from './application/event-bus.js';
import { MemoryEventBus } from './infrastructure/memory/memory-event-bus.js';
import { PolledEventBus } from './infrastructure/postgres/polled-event-bus.js';
import { PostgresEventBus } from './infrastructure/postgres/postgres-event-bus.js';
import { RabbitMqEventBus } from './infrastructure/rabbitmq/rabbitmq-event-bus.js';
import { RedisEventBus } from './infrastructure/redis/redis-event-bus.js';

/** Which transport carries events. The one decision this module has. */
export type EventBusTransportConfig =
  | { kind: 'memory' }
  | { kind: 'postgres' }
  | { kind: 'postgres-poll' }
  | ({ kind: 'rabbitmq' } & Connection)
  | ({ kind: 'redis' } & RedisSettings);

export function eventBusTransportConfigFromEnv(env: Env = process.env): EventBusTransportConfig {
  const { value, by } = chosen(env, 'JUNCTION_EVENT_BUS');
  switch (value) {
    case 'memory':
      return { kind: 'memory' };
    case 'postgres':
      return { kind: 'postgres' };
    case 'postgres-poll':
      return { kind: 'postgres-poll' };
    case 'rabbitmq':
      return { kind: 'rabbitmq', ...rabbitFromEnv(env, by) };
    case 'redis':
      return { kind: 'redis', ...redisFromEnv(env) };
    default:
      throw new Error(`JUNCTION_EVENT_BUS must be memory, postgres, postgres-poll, rabbitmq or redis, not "${value}"`);
  }
}

/**
 * The bus, for every context.
 *
 * Global for the same reason the database is: a context declares that it
 * publishes or listens, not which broker is underneath. Publishers inject
 * `EVENT_PUBLISHER`, which waits for the surrounding commit; subscribers
 * inject `EVENT_BUS` and call `subscribe` from `onModuleInit`, which is
 * before `start` runs here.
 */
@Global()
@Module({})
export class EventBusModule implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(EventBusModule.name);

  constructor(@Inject(EVENT_BUS) private readonly bus: EventBus) {}

  static forRoot(transport: EventBusTransportConfig): DynamicModule {
    const bus: Provider =
      transport.kind === 'memory'
        ? { provide: EVENT_BUS, inject: [POD_ID], useFactory: (podId: string) => new MemoryEventBus({ podId }) }
        : transport.kind === 'postgres'
          ? {
              provide: EVENT_BUS,
              inject: [DATABASE, DATABASE_URL, POD_ID],
              useFactory: (db: Database, url: string, podId: string) => new PostgresEventBus(db, url, { podId }),
            }
          : transport.kind === 'postgres-poll'
            ? { provide: EVENT_BUS, inject: [DATABASE, POD_ID], useFactory: (db: Database, podId: string) => new PolledEventBus(db, { podId }) }
          : transport.kind === 'redis'
            ? { provide: EVENT_BUS, inject: [REDIS, POD_ID], useFactory: (redis: RedisClient, podId: string) => new RedisEventBus(redis, { prefix: transport.prefix, podId }) }
            : { provide: EVENT_BUS, inject: [POD_ID], useFactory: (podId: string) => new RabbitMqEventBus({ url: transport.url, prefix: transport.prefix, podId }) };

    return {
      module: EventBusModule,
      providers: [
        bus,
        { provide: PUBLISHED_EVENTS, useFactory: () => new PublishedEvents() },
        {
          provide: EVENT_PUBLISHER,
          inject: [UNIT_OF_WORK, EVENT_BUS, PUBLISHED_EVENTS],
          useFactory: (uow: UnitOfWork, eventBus: EventBus, published: PublishedEvents) => new AfterCommitPublisher(uow, eventBus, published),
        },
      ],
      exports: [EVENT_BUS, EVENT_PUBLISHER, PUBLISHED_EVENTS],
    };
  }

  async onApplicationBootstrap(): Promise<void> {
    // Not awaited past a failure: a broker that is down at boot should not
    // keep the product surface from coming up. Adapters reconnect on their own.
    await this.bus.start().catch((error: unknown) => this.logger.warn(`event bus did not start: ${String(error)}`));
  }

  async onApplicationShutdown(): Promise<void> {
    await this.bus.stop();
  }
}

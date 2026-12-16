import { AsyncLocalStorage } from 'node:async_hooks';
import { Logger } from '@nestjs/common';
import type { Queryable } from './database.module.js';
import type { UnitOfWork } from './unit-of-work.js';

/**
 * The unit of work for the memory world, where there is no database to
 * commit. `run` groups its work and holds `afterCommit` effects until the
 * outermost `run` returns, as the Postgres one does on commit; nothing rolls
 * back. Code that asks for `queryable` is Postgres code and has no business here.
 */
export class MemoryUnitOfWork implements UnitOfWork {
  private readonly logger = new Logger(MemoryUnitOfWork.name);
  private readonly scopes = new AsyncLocalStorage<(() => Promise<void> | void)[]>();

  async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.scopes.getStore()) return work();
    const effects: (() => Promise<void> | void)[] = [];
    const result = await this.scopes.run(effects, work);
    for (const effect of effects) {
      try {
        await effect();
      } catch (error) {
        this.logger.warn(`An after-commit effect failed: ${String(error)}`);
      }
    }
    return result;
  }

  afterCommit(effect: () => Promise<void> | void): void {
    const effects = this.scopes.getStore();
    if (effects) {
      effects.push(effect);
      return;
    }
    void Promise.resolve(effect()).catch((error: unknown) => this.logger.warn(`An immediate effect failed: ${String(error)}`));
  }

  get queryable(): Queryable {
    throw new Error('The memory world has no database: this code path needs the Postgres unit of work.');
  }

  get inTransaction(): boolean {
    return this.scopes.getStore() !== undefined;
  }
}

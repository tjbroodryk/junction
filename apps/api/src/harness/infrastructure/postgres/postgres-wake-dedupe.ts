import { Inject, Injectable } from '@nestjs/common';
import { eq, lt } from 'drizzle-orm';
import { DATABASE, type Database } from '../../../database/database.module.js';
import type { WakeDedupe } from '../../application/ports.js';
import { wakeDedupe } from './schema.js';

@Injectable()
export class PostgresWakeDedupe implements WakeDedupe {
  constructor(@Inject(DATABASE) private readonly db: Database) {}

  async take(key: string, dueAt: Date): Promise<boolean> {
    const rows = await this.db.insert(wakeDedupe).values({ key, dueAt }).onConflictDoNothing().returning({ key: wakeDedupe.key });
    return rows.length > 0;
  }

  async release(key: string): Promise<void> {
    await this.db.delete(wakeDedupe).where(eq(wakeDedupe.key, key));
  }

  async prune(before: Date): Promise<number> {
    const rows = await this.db.delete(wakeDedupe).where(lt(wakeDedupe.dueAt, before)).returning({ key: wakeDedupe.key });
    return rows.length;
  }
}

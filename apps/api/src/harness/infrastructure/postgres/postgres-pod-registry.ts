import { Inject, Injectable } from '@nestjs/common';
import { and, eq, sql } from 'drizzle-orm';
import { DATABASE, type Database } from '../../../database/database.module.js';
import type { RegisteredPod, PodRegistry } from '../../application/liveness.js';
import { pod } from './schema.js';

@Injectable()
export class PostgresPodRegistry implements PodRegistry {
  constructor(@Inject(DATABASE) private readonly db: Database) {}

  async put(input: { id: string; liveness: string; meta: Record<string, unknown> }): Promise<RegisteredPod> {
    const [row] = await this.db
      .insert(pod)
      .values({ id: input.id, liveness: input.liveness, meta: input.meta })
      .onConflictDoUpdate({ target: pod.id, set: { liveness: input.liveness, meta: input.meta, registeredAt: sql`now()` } })
      .returning();
    return toRegistered(row as typeof pod.$inferSelect);
  }

  async list(liveness: string): Promise<RegisteredPod[]> {
    const rows = await this.db.select().from(pod).where(eq(pod.liveness, liveness));
    return rows.map(toRegistered);
  }

  async remove(input: Pick<RegisteredPod, 'id' | 'registeredAt'>): Promise<boolean> {
    // At the precision the registration was read back with: a Date stops at milliseconds, the column does not.
    const rows = await this.db
      .delete(pod)
      .where(and(eq(pod.id, input.id), sql`date_trunc('milliseconds', ${pod.registeredAt}) <= ${input.registeredAt}`))
      .returning({ id: pod.id });
    return rows.length > 0;
  }
}

function toRegistered(row: typeof pod.$inferSelect): RegisteredPod {
  return { id: row.id, liveness: row.liveness, meta: (row.meta as Record<string, unknown>) ?? {}, registeredAt: row.registeredAt };
}

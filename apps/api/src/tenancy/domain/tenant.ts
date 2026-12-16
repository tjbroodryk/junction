import { KEY_MODES, type KeyMode } from '@junction/shared/v1';

/** A tenant as junction keeps it: written the first time a request names it. */
export interface TenantRecord {
  id: string;
  /** Null: the install's default (`platform.keyMode`). */
  keyMode: KeyMode | null;
  /** Listed under the deployment config's `tenants:`, which then owns its settings. */
  managed: boolean;
  disabledAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface TenantChanges {
  /** Null goes back to the install's default. */
  keyMode?: KeyMode | null;
  disabled?: boolean;
}

/** What is wrong with a change to a tenant's settings; empty when nothing is. */
export function tenantChangesProblems(changes: { keyMode?: unknown; disabled?: unknown }): string[] {
  const problems: string[] = [];
  if (changes.keyMode !== undefined && changes.keyMode !== null && !(KEY_MODES as readonly unknown[]).includes(changes.keyMode)) {
    problems.push(`keyMode is one of ${KEY_MODES.join(', ')}, or null for this install's default`);
  }
  if (changes.disabled !== undefined && typeof changes.disabled !== 'boolean') problems.push('disabled is true or false');
  return problems;
}

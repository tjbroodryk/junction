import type { DedupeWindow } from '@junction/shared/v1';

/**
 * The window `at` falls in, as a label in `timezone`: `2026-10-11T14`,
 * `2026-10-11`, `2026-W41` (ISO week, Monday first), `2026-10`. Labels and
 * not instants, so taking a key compares strings and a window boundary is
 * wherever the local calendar puts it, daylight saving included.
 */
export function dedupeWindow(at: Date, window: DedupeWindow, timezone = 'UTC'): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' })
      .formatToParts(at)
      .map((part) => [part.type, part.value]),
  ) as Record<'year' | 'month' | 'day' | 'hour', string>;

  switch (window) {
    case 'hour':
      return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}`;
    case 'day':
      return `${parts.year}-${parts.month}-${parts.day}`;
    case 'month':
      return `${parts.year}-${parts.month}`;
    case 'week': {
      // ISO 8601: the week belongs to the year its Thursday is in.
      const local = new Date(Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day)));
      const weekday = local.getUTCDay() || 7;
      local.setUTCDate(local.getUTCDate() + 4 - weekday);
      const yearStart = Date.UTC(local.getUTCFullYear(), 0, 1);
      const week = Math.ceil(((local.getTime() - yearStart) / 86_400_000 + 1) / 7);
      return `${local.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
    }
  }
}

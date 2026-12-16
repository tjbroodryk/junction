import type { ConversationStatus, ToolCallStatus } from '@junction/shared/v1';

type AnyStatus = ConversationStatus | ToolCallStatus;

/**
 * The colour a status gets, decided once.
 *
 * Keyed on the wire contract's own vocabulary rather than a UI-local copy, so
 * a status added to `@junction/shared/v1` and not given a colour here shows up
 * as a compile error rather than as an unstyled grey pill nobody notices.
 */
const TONE: Record<AnyStatus, string> = {
  idle: 'var(--ink-muted)',
  running: 'var(--accent)',
  waiting: 'var(--warn)',
  cancelled: 'var(--ink-faint)',
  input_streaming: 'var(--accent)',
  input_available: 'var(--warn)',
  success: 'var(--ok)',
  error: 'var(--danger)',
  denied: 'var(--ink-faint)',
};

export function StatusBadge({ status }: { status: AnyStatus }) {
  const colour = TONE[status];
  return (
    <span
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
        padding: '2px 8px',
        borderRadius: 999,
        border: `1px solid ${colour}`,
        color: colour,
        fontSize: 12,
        fontWeight: 500,
        whiteSpace: 'nowrap',
      }}
    >
      <span
        aria-hidden
        style={{ width: 6, height: 6, borderRadius: 999, background: colour }}
      />
      {status.replace(/_/g, ' ')}
    </span>
  );
}

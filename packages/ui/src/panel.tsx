import type { ReactNode } from 'react';

export interface PanelProps {
  title?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  /** Scrolls its own content rather than the page. */
  scroll?: boolean;
}

/**
 * A titled surface.
 *
 * `scroll` puts the overflow *inside* the panel, which is the rule the whole
 * console follows: wide content — a part log, a JSON payload — scrolls in its
 * own box, and the page body never scrolls sideways.
 */
export function Panel({ title, actions, children, scroll = false }: PanelProps) {
  return (
    <section
      style={{
        background: 'var(--surface)',
        border: '1px solid var(--line)',
        borderRadius: 'var(--radius)',
        display: 'flex',
        flexDirection: 'column',
        minHeight: 0,
        overflow: 'hidden',
      }}
    >
      {(title || actions) && (
        <header
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 'var(--gap)',
            padding: '10px 14px',
            borderBottom: '1px solid var(--line)',
            fontWeight: 600,
          }}
        >
          <span>{title}</span>
          {actions}
        </header>
      )}
      <div
        style={{
          padding: 14,
          minHeight: 0,
          overflow: scroll ? 'auto' : 'visible',
        }}
      >
        {children}
      </div>
    </section>
  );
}

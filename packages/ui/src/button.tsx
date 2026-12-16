import type { ButtonHTMLAttributes, ReactNode } from 'react';

export type ButtonTone = 'default' | 'accent' | 'danger';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  tone?: ButtonTone;
  children: ReactNode;
}

const TONES: Record<ButtonTone, { background: string; color: string; border: string }> = {
  default: { background: 'var(--surface)', color: 'var(--ink)', border: 'var(--line)' },
  accent: { background: 'var(--accent)', color: 'var(--accent-ink)', border: 'var(--accent)' },
  danger: { background: 'var(--danger)', color: '#fff', border: 'var(--danger)' },
};

/**
 * Plain CSS on a plain element, and every colour a token.
 *
 * No variant explosion: three tones cover what this console does, and a fourth
 * should be a token change rather than another branch here.
 */
export function Button({ tone = 'default', children, style, ...rest }: ButtonProps) {
  const palette = TONES[tone];
  return (
    <button
      type="button"
      {...rest}
      style={{
        background: palette.background,
        color: palette.color,
        border: `1px solid ${palette.border}`,
        borderRadius: 'var(--radius-sm)',
        padding: '6px 12px',
        font: 'inherit',
        fontWeight: 500,
        cursor: rest.disabled ? 'not-allowed' : 'pointer',
        opacity: rest.disabled ? 0.55 : 1,
        ...style,
      }}
    >
      {children}
    </button>
  );
}

// Hairline UI components, MIT License. Copyright (c) 2026 Hairline UI.
// https://hairlineui.com/license#components
'use client';

import * as React from 'react';
import { TextMorph } from './text-morph.tsx';

/* ─────────────────────────────────────────────────────────
 * STATUS BUTTON: a button that tells you what happened
 *
 *   idle     "Save", with an optional icon
 *   pending  a spinner opens in; the label morphs to "Saving"
 *   success  a check draws itself; "Saved"
 *   error    the button gives a small shake; "Try again"
 *
 * Every change is one motion: the icon slot opens and closes,
 * icons swap through a blur, letters the labels share stay put
 * and the button's width eases to fit.
 * ───────────────────────────────────────────────────────── */

export type ActionStatus = 'idle' | 'pending' | 'success' | 'error';

export interface StatusButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  status?: ActionStatus;
  /** Labels per state; defaults to Save, Saving, Saved, Try again. */
  labels?: Partial<Record<ActionStatus, string>>;
  /** Shown before the label while idle. */
  icon?: React.ReactNode;
  variant?: 'primary' | 'outline' | 'ghost';
  /** "sm" is 28px tall, for toolbars and headers. */
  size?: 'default' | 'sm';
  /** Called this long after success (ms), e.g. to go back to idle. */
  onReset?: () => void;
  resetAfter?: number;
}

const LABELS: Record<ActionStatus, string> = { idle: 'Save', pending: 'Saving', success: 'Saved', error: 'Try again' };
const EASE = 'cubic-bezier(0.16,1,0.3,1)';
const FOCUS =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:ring-offset-2 focus-visible:ring-offset-background';

const reducedQuery = '(prefers-reduced-motion: reduce)';
const subscribeReduced = (onChange: () => void) => {
  const query = window.matchMedia(reducedQuery);
  query.addEventListener('change', onChange);
  return () => query.removeEventListener('change', onChange);
};
const useReducedMotion = () =>
  React.useSyncExternalStore(
    subscribeReduced,
    () => window.matchMedia(reducedQuery).matches,
    () => false,
  );

function Check({ drawn, reduced }: { drawn: boolean; reduced: boolean }) {
  return (
    <svg viewBox="0 0 16 16" fill="none">
      <path
        d="M3.5 8.5 6.5 11.5 12.5 4.5"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        pathLength={1}
        strokeDasharray={1}
        style={{
          strokeDashoffset: drawn ? 0 : 1,
          transition: drawn && !reduced ? `stroke-dashoffset 420ms ${EASE} 120ms` : 'none',
        }}
      />
    </svg>
  );
}

function Alert() {
  return (
    <svg viewBox="0 0 16 16" fill="none">
      <circle cx="8" cy="8" r="6.25" stroke="currentColor" strokeWidth="1.5" />
      <path d="M8 4.75v3.75" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" />
      <circle cx="8" cy="11" r="1" fill="currentColor" />
    </svg>
  );
}

export function StatusButton({
  status = 'idle',
  labels,
  icon,
  variant = 'primary',
  size = 'default',
  onReset,
  resetAfter = 1800,
  className = '',
  onClick,
  ...props
}: StatusButtonProps) {
  const reduced = useReducedMotion();
  const ref = React.useRef<HTMLButtonElement>(null);
  const label = { ...LABELS, ...labels }[status];
  const showIcon = status !== 'idle' || Boolean(icon);
  const busy = status === 'pending';
  const sm = size === 'sm';
  const iconSize = sm ? 14 : 16;

  // A short shake when it fails: the eye catches it even if you looked away.
  React.useEffect(() => {
    if (status !== 'error' || reduced) return undefined;
    ref.current?.animate(
      [
        { transform: 'none' },
        { transform: 'translateX(-4px)' },
        { transform: 'translateX(4px)' },
        { transform: 'translateX(-2px)' },
        { transform: 'none' },
      ],
      { duration: 380, easing: 'ease-out' },
    );

    return undefined;
  }, [status, reduced]);

  React.useEffect(() => {
    if (status !== 'success' || !onReset) return undefined;
    const timer = window.setTimeout(onReset, resetAfter);
    return () => window.clearTimeout(timer);
  }, [status, onReset, resetAfter]);

  const tone =
    status === 'error'
      ? 'bg-danger/10 text-danger shadow-[inset_0_0_0_1px_color-mix(in_oklab,var(--danger)_30%,transparent)] dark:text-danger'
      : variant === 'primary'
        ? 'bg-primary text-primary-foreground hover:bg-primary/90'
        : variant === 'ghost'
          ? `hover:bg-muted hover:text-foreground ${status === 'idle' ? 'text-muted-foreground' : 'text-foreground'}`
          : 'text-foreground shadow-[inset_0_0_0_1px_var(--border)] hover:bg-muted';

  const icons: Record<ActionStatus, React.ReactNode> = {
    idle: icon,
    // Spins only while pending, so a hidden spinner never keeps the page busy.
    pending: (
      <span
        className={`shrink-0 ${sm ? 'size-sm' : 'size-sm'} rounded-full border-[1.5px] border-current border-t-transparent opacity-80 motion-reduce:animate-none ${status === 'pending' ? 'animate-spin' : ''}`}
      />
    ),
    success: <Check drawn={status === 'success'} reduced={reduced} />,
    error: <Alert />,
  };

  return (
    <>
      <button
        ref={ref}
        type="button"
        aria-busy={busy || undefined}
        aria-disabled={busy || undefined}
        onClick={(e) => {
          if (busy) return e.preventDefault();
          onClick?.(e);
        }}
        className={`inline-flex cursor-pointer items-center justify-center rounded-full font-medium whitespace-nowrap transition-[background-color,color,box-shadow,scale,padding] duration-300 active:scale-[0.97] disabled:cursor-default aria-disabled:cursor-default motion-reduce:active:scale-100 ${
          sm ? `h-lg text-caption ${variant === 'ghost' ? 'px-xs' : 'px-sm'}` : 'h-touch px-md text-label'
        } ${FOCUS} ${tone} ${className}`}
        {...props}
      >
        <span
          aria-hidden="true"
          className={`relative flex shrink-0 items-center justify-center ${sm ? 'h-sm [&_svg]:size-sm' : 'h-md [&_svg]:size-md'}`}
          style={{
            width: showIcon ? iconSize : 0,
            marginRight: showIcon ? (sm ? 5 : 6) : 0,
            transition: reduced ? 'none' : `width 380ms ${EASE}, margin 380ms ${EASE}`,
          }}
        >
          {(['idle', 'pending', 'success', 'error'] satisfies ActionStatus[]).map((s) => (
            <span
              key={s}
              className="absolute inset-0 flex items-center justify-center"
              style={{
                opacity: s === status ? 1 : 0,
                transform: s === status ? 'none' : 'scale(0.6)',
                filter: s === status ? 'none' : 'blur(3px)',
                transition: reduced ? 'none' : `opacity 260ms ${EASE}, transform 380ms ${EASE}, filter 260ms ${EASE}`,
              }}
            >
              {icons[s]}
            </span>
          ))}
        </span>
        <TextMorph>{label}</TextMorph>
      </button>
      {/* Outside the button, so the announcement isn't read as part of its name. */}
      <output className="sr-only">{status === 'idle' ? '' : label}</output>
    </>
  );
}

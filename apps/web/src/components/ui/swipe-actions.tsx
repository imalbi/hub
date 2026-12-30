// Hairline UI · swipe-actions · MIT License
// Copyright (c) 2026 Hairline UI · https://hairlineui.com/license#components

'use client';

/* ─────────────────────────────────────────────────────────
 * SWIPE ACTIONS: a list row that slides left over one action
 *
 *   reveal    drag the row left (or swipe two fingers on a
 *             trackpad) to uncover the 76 px action box
 *   open      let go past half the box, or flick, and the row
 *             springs open; tap the row, anywhere else or
 *             Escape to close it. Opening one closes others
 *   arm       keep going past 62% of the row and the action
 *             takes the whole space; pulling back 24 px
 *             cancels. Let go while armed to run it
 *   remove    an action that removes the row slides it off
 *             and folds its height away in 380 ms; if the
 *             work fails, the row unfolds, slides back,
 *             shakes, and announces the failure
 *
 * A visually hidden button is reachable via Tab and screen
 * readers and appears only on keyboard focus, taking no room
 * at rest. The swipe cell stays out of the tab order.
 * ───────────────────────────────────────────────────────── */

import * as React from 'react';
import { EASE_OUT, INTERACTION_FOCUS, useInteractionReducedMotion } from './ui-interaction-motion.ts';
import { useSwipeRow } from './use-swipe-row.ts';

export type SwipeTone = 'neutral' | 'primary' | 'destructive';

export interface SwipeAction {
  id: string;
  label: string;
  /** Accessible name for the keyboard/screen-reader button when `label` is short. */
  ariaLabel?: string;
  icon: React.ReactNode;
  tone?: SwipeTone;
  /** The row leaves the list: slides out and folds away at once, and comes back if onAction throws. */
  removes?: boolean;
  onAction: () => void | Promise<void>;
}

export interface SwipeActionsProps extends Omit<React.HTMLAttributes<HTMLDivElement>, 'children'> {
  /** Names the row for screen readers, e.g. the post-it text or message subject. */
  label: string;
  /** Action revealed under the right edge when swiping left. */
  action: SwipeAction;
  /** Unfold on mount, for a row put back by an undo. */
  enter?: boolean;
  /** A dashed hairline under the row, folding away with it. */
  divider?: boolean;
  disabled?: boolean;
  /** Opaque background for the sliding front layer so it hides the action box behind it. */
  surfaceClassName?: string;
  /** False when the row already shows a button for the same action: no hidden twin in the tab order. */
  keyboardButton?: boolean;
  /** Localized status announcements for screen readers. */
  statusText?: {
    done: (actionLabel: string) => string;
    failed: (actionLabel: string) => string;
  };
  children: React.ReactNode;
}

const CELL = 76;
const TONES: Record<SwipeTone, string> = {
  neutral: 'bg-foreground/15 text-foreground',
  primary: 'bg-primary text-primary-foreground',
  destructive: 'bg-danger text-background',
};
// Cell starts off the row; after that the engine owns its transform, so these objects never change.
const OFF: React.CSSProperties = { transform: 'translate3d(100%,0,0)', visibility: 'hidden' };
const HIDDEN: React.CSSProperties = { opacity: 0 };

export function SwipeActions({
  label,
  action,
  enter = false,
  divider = false,
  disabled = false,
  surfaceClassName = 'bg-surface',
  keyboardButton = true,
  statusText,
  children,
  className = '',
  ...props
}: SwipeActionsProps) {
  const reduced = useInteractionReducedMotion();
  const [gone, setGone] = React.useState(enter && !reduced);
  const [failed, setFailed] = React.useState(false);
  const [said, setSaid] = React.useState('');
  const busy = React.useRef(false);
  const alive = React.useRef(true);
  const unfolded = React.useRef(false);
  const body = React.useRef<HTMLDivElement>(null);
  const timers = React.useRef(new Set<ReturnType<typeof setTimeout>>());
  const latestAction = React.useRef(action);
  const latestStatus = React.useRef(statusText);
  React.useLayoutEffect(() => {
    latestAction.current = action;
    latestStatus.current = statusText;
  });

  const wait = (ms: number) =>
    new Promise<void>((resolve) => {
      const t = setTimeout(
        () => {
          timers.current.delete(t);
          resolve();
        },
        reduced ? 0 : ms,
      );
      timers.current.add(t);
    });

  const fail = (current: SwipeAction) => {
    if (!alive.current) return;
    setFailed(true);
    setSaid(latestStatus.current?.failed(current.label) ?? `${label}: ${current.label}`);
    if (!reduced) {
      body.current?.animate(
        [
          { transform: 'none' },
          { transform: 'translateX(-5px)' },
          { transform: 'translateX(5px)' },
          { transform: 'translateX(-3px)' },
          { transform: 'none' },
        ],
        { duration: 380, easing: 'ease-out' },
      );
    }
    const t = setTimeout(() => {
      timers.current.delete(t);
      setFailed(false);
    }, 2600);
    timers.current.add(t);
  };

  const run = async (via: 'swipe' | 'cell' | 'button') => {
    const current = latestAction.current;
    if (busy.current || disabled) return;
    busy.current = true;
    setFailed(false);
    async function execute() {
      if (current.removes) {
        // Optimistic: the row leaves now, and comes back only if the work fails.
        await commit();
        if (!alive.current) return;
        setGone(true);
        let removedOk = true;
        try {
          await current.onAction();
        } catch {
          removedOk = false;
        }
        if (removedOk) {
          if (alive.current) setSaid(latestStatus.current?.done(current.label) ?? `${label}: ${current.label}`);
        } else {
          if (!alive.current) return;
          setGone(false);
          await wait(360);
          restore();
          await wait(420);
          fail(current);
        }
        return;
      }
      if (via === 'swipe') await commit();
      else close();
      let ok = true;
      try {
        await current.onAction();
      } catch {
        ok = false;
      }
      if (!alive.current) return;
      if (via === 'swipe') {
        await wait(140);
        restore();
      }
      if (ok) {
        setSaid(latestStatus.current?.done(current.label) ?? `${label}: ${current.label}`);
      } else {
        await wait(380);
        fail(current);
      }
    }
    await execute().finally(() => {
      busy.current = false;
    });
  };

  const { attachSurface, attachFront, attachCell, attachFace, open, close, commit, restore, remeasure } = useSwipeRow({
    cellWidth: CELL,
    reduced,
    disabled,
    onFull: () => void run('swipe'),
  });

  React.useEffect(() => {
    alive.current = true;
    const pending = timers.current;
    return () => {
      alive.current = false;
      pending.forEach(clearTimeout);
    };
  }, []);

  // A row put back by an undo unfolds once after mount.
  React.useEffect(() => {
    if (unfolded.current || !gone || !enter) return;
    unfolded.current = true;
    let b = 0;
    const a = requestAnimationFrame(() => {
      b = requestAnimationFrame(() => setGone(false));
    });
    return () => {
      cancelAnimationFrame(a);
      cancelAnimationFrame(b);
    };
  }, [enter, gone]);

  // Label changed (e.g. Letta <-> Da leggere): measure the face again.
  React.useEffect(() => {
    remeasure();
  }, [action.label, remeasure]);

  return (
    <div
      className={`grid ${className}`}
      style={{
        gridTemplateRows: gone ? '0fr' : '1fr',
        opacity: gone ? 0 : 1,
        transition: reduced
          ? 'none'
          : `grid-template-rows 380ms ${EASE_OUT} ${gone ? '120ms' : '0ms'}, opacity ${gone ? 260 : 320}ms ${EASE_OUT} ${gone ? '160ms' : '0ms'}`,
      }}
      {...props}
    >
      <div className="min-h-0 overflow-hidden">
        {/* overflow-clip, not hidden: focusing a button inside scrolled a hidden box sideways and uncovered the cell. */}
        <fieldset
          ref={attachSurface}
          aria-label={label}
          data-failed={failed || undefined}
          data-open={open ? 'true' : undefined}
          className={`group/row relative isolate m-0 min-w-0 touch-pan-y overflow-clip border-0 p-0 data-[moving]:select-none ${divider ? 'border-b border-dashed border-border' : ''}`}
        >
          <button
            ref={attachCell}
            type="button"
            tabIndex={-1}
            aria-hidden="true"
            onClick={() => void run('cell')}
            className={`absolute inset-y-0 left-0 w-full cursor-pointer will-change-transform ${TONES[action.tone ?? 'neutral']}`}
            style={OFF}
          >
            <span
              ref={attachFace}
              className="absolute top-1/2 left-0 flex -translate-y-1/2 flex-col items-center gap-3xs text-caption whitespace-nowrap will-change-transform [&_svg]:size-icon"
              style={HIDDEN}
            >
              {action.icon}
              {action.label}
            </span>
          </button>
          <div
            ref={attachFront}
            data-swipe-face=""
            className={`relative z-30 will-change-transform ${surfaceClassName} ${disabled ? 'opacity-60' : ''}`}
          >
            <div ref={body} className="min-w-0 flex-1">
              {children}
            </div>
            {keyboardButton && (
              <button
                type="button"
                aria-label={action.ariaLabel ?? `${action.label}: ${label}`}
                disabled={disabled}
                onClick={() => void run('button')}
                className={`sr-only whitespace-nowrap focus-visible:not-sr-only focus-visible:absolute focus-visible:top-1/2 focus-visible:right-xs focus-visible:z-40 focus-visible:inline-flex focus-visible:min-h-touch focus-visible:-translate-y-1/2 focus-visible:cursor-pointer focus-visible:items-center focus-visible:rounded-full focus-visible:bg-background focus-visible:px-sm focus-visible:text-caption focus-visible:font-medium focus-visible:text-foreground focus-visible:shadow-[inset_0_0_0_1px_var(--border)] ${INTERACTION_FOCUS}`}
              >
                {action.label}
              </button>
            )}
          </div>
        </fieldset>
      </div>
      <output className="sr-only">{said}</output>
    </div>
  );
}
